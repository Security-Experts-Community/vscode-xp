import { compactJsonLiterals, hasLosslessJsonNumbers, preservesJsonMembers } from './jsonNumberSafety';
import { preserveJsonExpectationLayout } from './jsonExpectationLayout';

/** A lossless layout of .sc/.tc directives. This does not interpret table-list semantics. */
export interface ScenarioDirective {
  kind: 'input' | 'expectation';
  start: number;
  end: number;
  jsonStart?: number;
  jsonEnd?: number;
  cardinality?: string;
  negated?: boolean;
}

type ParsedScenarioObject = { parsed: unknown; strict: boolean };

export class TestScenario {
  public readonly directives: ScenarioDirective[];
  private readonly preamble: RegExpExecArray | null;

  constructor(public readonly source: string, private readonly unitPanes = false) {
    this.directives = TestScenario.readDirectives(source);
    // Two empty lines separate the panes when the form creates a .sc file.
    this.preamble = unitPanes && this.directives.length > 0 && this.directives.every(directive => directive.kind === 'expectation')
      ? /^(\uFEFF?)((?:[\t ]*#[^\r\n]*\r?\n|[\t ]*\r?\n)*?[\t ]*#[^\r\n]*)((?:\r?\n){3,})/.exec(source)
      : null;
  }

  public getInput(): string {
    if (this.preamble) return this.preamble[2];
    if (this.unitPanes && this.directives.length === 0 && TestScenario.onlyComments(this.source))
      return this.source.trim();
    return this.project('input');
  }

  public getExpectation(): string {
    return this.project('expectation');
  }

  private static onlyComments(text: string): boolean {
    return text.replace(/^\uFEFF/, '').split(/\r?\n/).every(line => !line.trim() || /^[\t ]*#/.test(line));
  }

  /** The .sc form can edit JSON events, assertions and table setup that it can project. */
  public hasUnrecognizedText(): boolean {
    let offset = this.source.startsWith('\uFEFF') ? 1 : 0;
    for (const directive of this.directives) {
      if (!TestScenario.onlyComments(this.source.slice(offset, directive.start)) ||
        (directive.jsonEnd === undefined &&
          !/^[\t ]*table_list[\t ]+default[\t ]*(?:#.*)?\r?$/.test(this.source.slice(directive.start, directive.end))))
        return true;
      offset = directive.end;
    }
    return !TestScenario.onlyComments(this.source.slice(offset));
  }

  /** Keep interleaved input/expect/table_list instructions in their original slots. */
  public compose(input: string, expectation: string): string {
    const sameInput = TestScenario.canonical(input) === TestScenario.canonical(this.getInput());
    const sameExpectation = TestScenario.canonical(expectation) === TestScenario.canonical(this.getExpectation());
    if (sameInput && sameExpectation) return this.source;

    const newInput = new TestScenario(input);
    const newExpectation = new TestScenario(expectation);
    if (
      this.hasUnrecognizedText() || newInput.hasUnrecognizedText() || newExpectation.hasUnrecognizedText() ||
      newInput.directives.some(directive => directive.kind !== 'input') ||
      newExpectation.directives.some(directive => directive.kind !== 'expectation')
    ) {
      throw new Error('Сценарий содержит неизвестные директивы. Измените исходный .sc-файл явно; форма не может безопасно заменить его содержимое.');
    }

    const eol = this.source.includes('\r\n') ? '\r\n' : '\n';
    const preamble = this.preamble;
    if (preamble) {
      const [, bom, , separator] = preamble;
      const inputPart = sameInput ? preamble[0]
        : bom + (input.trim() ? input.replace(/\r?\n/g, eol) + separator : '');
      return inputPart + new TestScenario(this.source.slice(preamble[0].length)).compose('', expectation);
    }

    if (this.directives.length === 0) {
      const previousInput = this.getInput().replace(/\r\n/g, '\n');
      const nextInput = input.replace(/\r\n/g, '\n');
      if (previousInput && !sameInput && !nextInput.startsWith(previousInput + '\n'))
        throw new Error('Чтобы изменить исходные комментарии, откройте файл .sc.');
      const addedInput = sameInput ? '' : nextInput.slice(previousInput.length).trim();
      const additions = [addedInput, expectation.trim()].filter(Boolean).join(eol + eol).replace(/\r?\n/g, eol);
      const target = previousInput && !addedInput ? 3 : 2;
      const trailingNewlines = (/(?:\r?\n)+$/.exec(this.source)?.[0] ?? '').split('\n').length - 1;
      const separator = this.source ? eol.repeat(Math.max(0, target - trailingNewlines)) : '';
      return this.source + (additions ? separator + additions : '');
    }

    const kinds = this.directives.map((directive) => directive.kind);
    const interleaved = kinds.some(
      (kind, index) => kind === 'input' && kinds.slice(0, index).includes('expectation')
    );
    const inputs = newInput.blocks();
    const expectations = newExpectation.blocks();
    const matchesLayout =
      !inputs.some((part) => part.kind !== 'input') &&
      !expectations.some((part) => part.kind !== 'expectation') &&
      inputs.length === kinds.filter((kind) => kind === 'input').length &&
      expectations.length === kinds.filter((kind) => kind === 'expectation').length;
    if (!matchesLayout) {
      if (!interleaved) {
        const leading = /^\s*/.exec(this.source)?.[0] ?? '';
        const trailing = /\s*$/.exec(this.source)?.[0] ?? '';
        const body = [input.trim(), expectation.trim()].filter(Boolean).join('\n\n').replace(/\r?\n/g, eol);
        return leading + body + trailing;
      }
      throw new Error(
        'Сценарий содержит чередующиеся входные данные и проверки. Измените число или порядок директив в исходном .sc-файле: форма не может безопасно переставить их.'
      );
    }

    let inputIndex = 0;
    let expectationIndex = 0;
    let start = 0;
    return this.directives
      .map((directive, index) => {
        const end = index === this.directives.length - 1 ? this.source.length : directive.end;
        const original = this.source.slice(start, end);
        start = end;
        const replacement =
          directive.kind === 'input'
            ? inputs[inputIndex++].text
            : expectations[expectationIndex++].text;
        if ((directive.kind === 'input' ? sameInput : sameExpectation) ||
          TestScenario.canonical(original) === TestScenario.canonical(replacement)) return original;
        // The form projects nonadjacent blocks into panes. Keep their original separators on save.
        return (/^\s*/.exec(original)?.[0] ?? '') + replacement.replace(/\r?\n/g, eol) +
          (/\s*$/.exec(original)?.[0] ?? '');
      })
      .join('');
  }

  /** Updating one event must not silently rewrite independent, negative or count assertions. */
  public getSinglePositiveExpectation(): ScenarioDirective {
    const expectations = this.directives.filter((directive) => directive.kind === 'expectation');
    if (
      expectations.length !== 1 ||
      !/^\d+$/.test(expectations[0].cardinality ?? '') ||
      Number(expectations[0].cardinality) < 1 ||
      expectations[0].jsonStart === undefined
    ) {
      throw new Error(
        'Автообновление поддерживает одну положительную expect-проверку. Несколько проверок, not, 0, any и проверки таблиц нужно редактировать явно.'
      );
    }
    const directive = expectations[0];
    // Automatic replacement requires the original strict JSON, even on SDKs
    // accepting a trailing comma in an existing scenario.
    JSON.parse(this.source.slice(directive.jsonStart, directive.jsonEnd));
    return directive;
  }

  public replaceExpectedEvent(event: string): string {
    const directive = this.getSinglePositiveExpectation();
    const object = JSON.parse(event);
    if (!object || typeof object !== 'object' || Array.isArray(object)) {
      throw new Error('Ожидается одно JSON-событие');
    }
    const replacement = preserveJsonExpectationLayout(this.getExpectedEvent(), event);
    return this.source.slice(0, directive.jsonStart) + replacement + this.source.slice(directive.jsonEnd);
  }

  public getExpectedEvent(): string {
    const directive = this.getSinglePositiveExpectation();
    return this.source.slice(directive.jsonStart, directive.jsonEnd);
  }

  private project(kind: ScenarioDirective['kind']): string {
    const eol = this.unitPanes && this.source.includes('\r\n') ? '\r\n' : '\n';
    return this.blocks()
      .filter((block) => block.kind === kind)
      .map((block) => block.text)
      .join(eol);
  }

  private blocks(): { kind: ScenarioDirective['kind']; text: string }[] {
    let start = this.preamble?.[0].length ?? 0;
    return this.directives.map((directive, index) => {
      const end = index === this.directives.length - 1 ? this.source.length : directive.end;
      const text = this.source.slice(start, end).trim();
      start = end;
      return { kind: directive.kind, text };
    });
  }

  /**
   * canonical() without the single positive expectation: what the SDK consumes. After Update
   * expected the draft differs from the file only here, which Replace and Save rewrites anyway.
   */
  public static canonicalInputs(source: string): string {
    try { return TestScenario.canonical(new TestScenario(source).replaceExpectedEvent('{}')); }
    catch { return TestScenario.canonical(source); }
  }

  /** Only a read-only run may delegate an unmodified scenario to the SDK without parsing it. */
  public static matchesSavedRunSource(left: string, right: string): boolean {
    if (typeof left !== 'string' || typeof right !== 'string') return false;
    if (left.replace(/\r\n/g, '\n') === right.replace(/\r\n/g, '\n')) return true;
    try { return TestScenario.canonical(left) === TestScenario.canonical(right); }
    catch { return false; }
  }

  /** Distinguish an intentional SDK smoke run from an assertion check.
   * Restrict this warning to comments, blank lines and table setup. Leave
   * unfamiliar syntax to the SDK instead of guessing its meaning.
   */
  public static inputOnly(source: string | undefined): boolean {
    if (typeof source !== 'string') return false;
    return source.split(/\r?\n/).every(line => {
      const row = line.trim();
      if (!row || row.startsWith('#') || /^table_list[\t ]+default$/.test(row)) return true;
      if (!/^table_list[\t ]+\{/.test(row)) return false;
      try { JSON.parse(row.slice(row.indexOf('{'))); return true; }
      catch { return false; }
    });
  }

  public static canonical(source: string): string {
    const blocks: { start: number; end: number; object: ParsedScenarioObject }[] = [];
    TestScenario.readDirectives(source, (start, end, object) => blocks.push({ start, end, object }));
    let result = '';
    let offset = 0;
    for (const { start, end, object: { parsed, strict } } of blocks) {
      result += source.slice(offset, start);
      const json = source.slice(start, end);
      const sorted = strict && hasLosslessJsonNumbers(json) ? JSON.stringify(TestScenario.sortJson(parsed)) : undefined;
      result += sorted && preservesJsonMembers(json, sorted) ? sorted : compactJsonLiterals(json);
      offset = end;
    }
    result += source.slice(offset);
    return result.replace(/\r\n/g, '\n').trim();
  }

  /** evt-tests accepts a single trailing member comma in a one-line object.
   * Keep source bytes and offsets, restrict support to display, manual edits
   * and execution, and leave all other malformed JSON rejected. */
  public static parseScenarioObject(json: string): ParsedScenarioObject {
    try { return { parsed: JSON.parse(json), strict: true }; }
    catch (error) {
      const tail = /,[\t ]*\}$/.exec(json);
      if (!tail || /[\r\n]/.test(json) || /^\{[\t ]*$/.test(json.slice(0, tail.index))) throw error;
      return { parsed: JSON.parse(json.slice(0, tail.index) + '}'), strict: false };
    }
  }

  private static sortJson(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(TestScenario.sortJson);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, TestScenario.sortJson((value as Record<string, unknown>)[key])])
    );
  }

  private static readDirectives(source: string,
    onJson?: (start: number, end: number, object: ParsedScenarioObject) => void): ScenarioDirective[] {
    const directives: ScenarioDirective[] = [];
    const pattern = /^[\t ]*(expect(?:\b|(?=(?:not|any|table_list|\d+)\b))|table_list\b|\{)/gm;
    let match: RegExpExecArray | null;
    // A UTF-8 signature is outside the first directive. Keep original UTF-16 offsets.
    const signature = source.charCodeAt(0) === 0xfeff;
    const search = signature ? ' ' + source.slice(1) : source;
    while ((match = pattern.exec(search))) {
      const start = signature && match.index === 0 ? 1 : match.index;
      const lineEnd = source.indexOf('\n', start);
      const endOfLine = lineEnd === -1 ? source.length : lineEnd;
      const isExpectation = match[1] === 'expect';
      const tail = source.slice(start);
      const exclusion = isExpectation ? /^[\t ]*expect[\t ]*not[\t ]*(table_list)\b\s*/.exec(tail) : null;
      const header = isExpectation
        ? exclusion ?? /^[\t ]*expect[\t ]*(\d+|not|any|table_list)\b\s*/.exec(tail)
        : match[1] === 'table_list'
          ? /^[\t ]*table_list\b\s*/.exec(tail)
          : /^[\t ]*/.exec(tail);
      const cardinality = isExpectation ? header?.[1] : undefined;
      const bodyStart = header ? start + header[0].length : undefined;
      // A brace in a trailing comment is not an event. JSON may start on the following line.
      const jsonStart =
        bodyStart !== undefined && source[bodyStart] === '{' ? bodyStart : undefined;
      const jsonEnd = jsonStart === undefined ? undefined : TestScenario.jsonEnd(source, jsonStart, onJson);
      const end = jsonEnd ?? endOfLine;
      directives.push({
        kind: isExpectation ? 'expectation' : 'input',
        start,
        end,
        jsonStart,
        jsonEnd,
        cardinality,
        ...(exclusion ? { negated: true } : {})
      });
      pattern.lastIndex = end;
    }
    return directives;
  }

  private static jsonEnd(source: string, start: number,
    onJson?: (start: number, end: number, object: ParsedScenarioObject) => void): number {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < source.length; index++) {
      const char = source[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (char === '{' || char === '[') depth++;
      else if (char === '}' || char === ']') {
        depth--;
        if (depth === 0) {
          const object = TestScenario.parseScenarioObject(source.slice(start, index + 1));
          onJson?.(start, index + 1, object);
          return index + 1;
        }
      }
    }
    throw new Error('Незавершенное JSON-событие в сценарии теста');
  }
}
