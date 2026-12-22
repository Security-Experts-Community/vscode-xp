import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';

import { IValidator } from './IValidator';
import { actionBlocks, closingOffset, readExpression, sourceFor, ungroup, whitelistCalls } from './sourceMask';
import type { PreparedSource, SourceBlock, SourceRange } from './sourceMask';

type Bindings = Map<string, string>;
type Flow = Bindings[] | 'limited' | undefined;
type Action = { branch?: string; target?: string; dest?: string; input?: string; offset: number; rhs?: SourceRange };
const parsedActions = new WeakMap<SourceBlock, Action[] | 'limited' | undefined>();
type Branch = { remaining: Bindings[]; finished: Bindings[]; hasElse: boolean };
const alertKey = 'alert.key';
const field = '[A-Za-z_]\\w*(?:\\.\\w+)*';
const literals = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;
const writes = new RegExp(
  '(?<![\\w.$:])(?<branch>if|elif|else|endif)\\b(?![.:])' +
  '|\\$(?<target>' + field + ')\\s*=(?!=)' +
  '|(?<![\\w.$:])copy_fields\\s*\\(\\s*\\$(?<dest>' + field + ')\\s*,\\s*(?<input>' + field + ')\\s*\\)',
  'g'
);
const equality = new RegExp("^\\s*(" + field + ")\\s*==\\s*(['\"])([\\w.-]+)\\2\\s*$");
const substitution = new RegExp(literals.source + '|\\$(' + field + ')|\\s+', 'g');

function lookup(env: Bindings | undefined, path: string): string | undefined {
  if (!env) return;
  const exact = env.get(path);
  if (exact !== undefined) return exact;
  for (let dot = path.lastIndexOf('.'); dot >= 0; dot = path.lastIndexOf('.', dot - 1)) {
    const copy = env.get(path.slice(0, dot) + '.*');
    if (copy !== undefined) return copy + path.slice(dot);
  }
}

/** Keep literal bytes, field direction, argument order, and null positions. */
function canonical(expression: string, env?: Bindings): string {
  const prior = lookup(env, alertKey);
  const fallback = /^coalesce\s*\(\s*\$alert\.key\s*,([\s\S]*)\)$/.exec(expression);
  if (fallback && env) {
    if (prior !== undefined && prior !== 'null') return prior;
    expression = fallback[1];
  }
  return expression.replace(substitution, (token, path: string | undefined, pos: number) => {
    if (path) {
      const replacement = lookup(env, path);
      if (replacement === undefined) return token;
      // Preserve precedence when substituting a computed alias inside a larger expression.
      return token === expression || !replacement.includes('+') ? replacement : '(' + replacement + ')';
    }
    if (token.startsWith("'") && !/["\\]/.test(token.slice(1, -1))) return '"' + token.slice(1, -1) + '"';
    if (!token.trim()) {
      return /\w/.test(expression[pos - 1] ?? '') && /\w/.test(expression[pos + token.length] ?? '') ? ' ' : '';
    }
    return token;
  });
}

function keyExpression(source: PreparedSource, operand: SourceRange, env?: Bindings): string {
  const expression = ungroup(source, operand);
  // A grouped field immediately inside a call has the same value as the field.
  const text = expression.text.replace(new RegExp(literals.source + '|\\(\\s*\\(\\s*(\\$?' + field + ')\\s*\\)\\s*\\)', 'g'),
    (match, member) => member ? '(' + member + ')' : match);
  return canonical(text, env);
}

// Compare simple event-filter facts only when they are required by the entire filter.
function filterFacts(source: PreparedSource, event: number, end: number): Map<string, string> {
  const facts = new Map<string, string>();
  const filter = /\bfilter\s*\{/.exec(source.code.slice(event, end));
  if (!filter) return facts;
  const start = event + filter.index + filter[0].length;
  const close = closingOffset(source, start - 1);
  if (close === undefined || close > end) return facts;
  let term = start;
  const record = (stop: number) => {
    const pair = equality.exec(source.visible.slice(term, stop));
    if (pair) facts.set(pair[1], pair[3]);
  };
  const keywords = /(?<![\w.$:])(?:and|or)\b(?![.:])/y;
  for (let pos = start; pos < close; pos++) {
    const nested = closingOffset(source, pos);
    if (nested !== undefined) pos = nested;
    else if (source.code[pos] === 'a' || source.code[pos] === 'o') {
      keywords.lastIndex = pos;
      const operator = keywords.exec(source.code);
      if (operator?.[0] === 'or') return new Map();
      if (operator) {
        record(pos);
        pos = keywords.lastIndex - 1;
        term = pos + 1;
      }
    }
  }
  record(close);
  return facts;
}

function guardTruth(source: PreparedSource, start: number, facts?: ReadonlyMap<string, string>): boolean | undefined {
  if (!facts?.size) return;
  const condition = /^\s*([^()\r\n]+?)\s+then\b/.exec(source.visible.slice(start, start + 256));
  const pair = condition && equality.exec(condition[1]);
  if (pair && facts.has(pair[1])) return facts.get(pair[1]) === pair[3];
}

function readActions(source: PreparedSource, block: SourceBlock): Action[] | 'limited' | undefined {
  const { bodyStart, bodyEnd } = block;
  const result: Action[] = [];
  const tokens = new RegExp(writes.source, 'g');
  tokens.lastIndex = bodyStart;
  let token: RegExpExecArray | null;
  while ((token = tokens.exec(source.code)) && token.index < bodyEnd) {
    if (result.length >= 1024) return 'limited';
    const action: Action = { ...token.groups, offset: tokens.lastIndex };
    if (action.target) {
      action.rhs = readExpression(source, action.offset, bodyEnd);
      if (!action.rhs.text) return;
      if (action.rhs.text.length > 2048) return 'limited';
      tokens.lastIndex = action.rhs.end;
    }
    result.push(action);
  }
  return result;
}

function blockKeys(source: PreparedSource, block: SourceBlock, live: Bindings[], facts?: ReadonlyMap<string, string>): Flow {
  if (!parsedActions.has(block)) parsedActions.set(block, readActions(source, block));
  const actions = parsedActions.get(block);
  if (!Array.isArray(actions)) return actions;
  const branches: Branch[] = [];
  let work = 0;
  for (const { branch, target, dest, input, offset, rhs } of actions) {
    if (live.length > 16 || branches.length > 8) return 'limited';
    const current = branches[branches.length - 1];
    if (branch === 'if') {
      const truth = guardTruth(source, offset, facts);
      branches.push({ remaining: truth === true ? [] : live.map(env => new Map(env)), finished: [], hasElse: false });
      if (truth === false) live = [];
    } else if (branch === 'elif' || branch === 'else') {
      if (!current || current.hasElse) return;
      current.finished.push(...live);
      if (current.finished.length > 16) return 'limited';
      current.hasElse = branch === 'else';
      live = current.hasElse ? current.remaining : current.remaining.map(env => new Map(env));
    } else if (branch === 'endif') {
      if (!current) return;
      branches.pop();
      live.push(...current.finished, ...(current.hasElse ? [] : current.remaining));
    } else if (dest && input) {
      for (const env of live) {
        const prefix = dest + '.';
        for (const name of env.keys()) if (name.startsWith(prefix)) env.delete(name);
        env.set(prefix + '*', input);
      }
    } else if (target && rhs) {
      for (const env of live) {
        // Limit repeated expansion of aliases and copying of analysis state across branches.
        const value = keyExpression(source, rhs, env);
        if (value.length > 2048 || (work += value.length) > 65536 || env.size > 128) return 'limited';
        env.set(target, value);
      }
    }
  }
  return branches.length ? undefined : live.length <= 16 ? live : 'limited';
}

function inheritedKey(value: string) {
  return value === alertKey || value === 'lower(alert.key)';
}

export class WhitelistingAndAlertKeyValidator extends IValidator {
  constructor(locale?: string) {
    super(['co'], locale);
  }

  protected validateImpl(document: TextDocument, limit: number): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    const source = sourceFor(document);
    const calls = whitelistCalls(source);
    if (!calls.length) return diagnostics;

    const headers = [...source.code.matchAll(/(?<![\w.$:])(event|rule)\s+([A-Za-z_]\w*)\s*:/g)];
    const rules = headers.filter(header => header[1] === 'rule');
    if (rules.length !== 1) return diagnostics;
    const rule = rules[0];
    const blocks = actionBlocks(source);
    const byName = new Map<string, SourceBlock>();
    for (const block of blocks) {
      if (byName.has(block.name)) return diagnostics;
      byName.set(block.name, block);
    }
    const headerEnd = blocks[0] ? blocks[0].bodyStart - 1 : source.code.length;
    const headerStart = rule.index + rule[0].length;
    if (headerEnd - headerStart > 4096) return diagnostics;
    const header = source.code.slice(headerStart, headerEnd);
    const expression = header.replace(/\b(?:on\s+\w+|init|emit)\s*$/, '').trim()
      .replace(/(?<=\))\s+timer\s+\d+\s*(?:ms|[smhd])$/, '');
    // Only single-event rules and alternatives have unambiguous event ownership here.
    const simple = expression.length < 1024 && /^[\s(]*[A-Za-z_]\w*[\s)]*(?:\bor\b[\s(]*[A-Za-z_]\w*[\s)]*)*$/.test(expression);
    if (!simple) return diagnostics;
    const events = new Set(expression.match(/[A-Za-z_]\w*/g));
    const byEvent = new Map<string, { keys: string[]; emitOnly: boolean } | 'limited' | undefined>();
    const reported = new Set<string>();
    const emit = byName.get('emit');
    const init = byName.get('init');
    const initial = init ? blockKeys(source, init, [new Map()]) : [new Map<string, string>()];
    let section = 0;
    for (const call of calls) {
      if (diagnostics.length >= limit || !initial) break;
      while (headers[section + 1]?.index < call.start) section++;
      const event = headers[section]?.[2];
      if (!event || headers[section][1] !== 'event' || call.start < headers[section].index || !events.has(event)) continue;
      if (!byEvent.has(event)) {
        if (byEvent.size >= 128) break;
        const on = byName.get('on ' + event);
        const active = on && Array.isArray(initial)
          ? blockKeys(source, on, initial.map(env => new Map(env)), filterFacts(source, headers[section].index, headers[section + 1]?.index ?? rule.index))
          : Array.isArray(initial) ? initial.map(env => new Map(env)) : initial;
        const emitOnly = Array.isArray(active) && active.every(env => env.size === 0);
        const final = Array.isArray(active) && emit ? blockKeys(source, emit, active) : active;
        byEvent.set(event, Array.isArray(final) ? { keys: final.map(env => lookup(env, alertKey) ?? 'null'), emitOnly } : final);
      }
      const state = byEvent.get(event);
      if (!state) continue;

      // Base forms pass (name, host, user, value ...); optimized and context forms start at value.
      const base = /^filter::CheckWL_(?:White|Black)List(?:Regex|Value)(?:_Exc)?(?:_\d+)?$/.test(call.name);
      const alternatives = base || /_Opt_\d+(?:_\d+)?$/.test(call.name);
      const args = call.arguments.slice(base ? 3 : 1, alternatives ? undefined : 2);
      if (!args.length || args.some(arg => !arg.text || arg.text.length > 2048)) continue;
      const expected = new Set(args.map(arg => keyExpression(source, arg)));
      const inherited = [...expected].some(inheritedKey);
      const matches = (key: string) => expected.has(key) || (inheritedKey(key) && inherited);
      if (state !== 'limited' && state.keys.every(matches)) continue;
      // Without event writes, emit can depend on retained output fields of the same shape.
      if (state !== 'limited' && emit && state.emitOnly && state.keys.every(key =>
        expected.has(key.replace(substitution, (part, path) => path ?? part)))) continue;
      const ambiguous = state === 'limited' || state.keys.some(key => matches(key) || inheritedKey(key) ||
        [...key.matchAll(substitution)].some(token => token[1] !== undefined));
      const report = JSON.stringify([event, ...expected]);
      if (reported.has(report)) continue;
      reported.add(report);
      const [argument] = args;
      diagnostics.push(this.getDiagnosticsByOffset(
        argument.text, argument.start, document,
        state === 'limited'
          ? this.message('Не удалось сопоставить ключи во всех ветках.', 'The keys could not be compared across all branches.')
          : this.message('Проверьте соответствие ключа CheckWL и alert.key.', 'Check that the CheckWL key matches alert.key.'),
        ambiguous ? DiagnosticSeverity.Information : DiagnosticSeverity.Warning
      ));
    }
    return diagnostics;
  }
}
