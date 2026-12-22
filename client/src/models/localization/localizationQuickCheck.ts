/** Draft-only checks. No files, SDK processes, saved-model mutation or XP evaluation. */
export interface LocalizationQuickCheckDraft {
  RuDescription: string;
  EnDescription: string;
  Criteria: string[];
  RuLocalizations: string[];
  EnLocalizations: string[];
  LocalizationIds: string[];
}
export interface LocalizationQuickCheckIssue {
  code: string;
  severity: 'error' | 'warning';
  target: 'description' | 'criteria' | 'ru' | 'en';
  field?: string;
  index?: number;
  localizationId?: string;
  language?: 'ru' | 'en';
  relatedTarget?: 'ru' | 'en';
  placeholderDifference?: { ruOnly: string[]; enOnly: string[] };
  missingFields?: string[];
  message: string;
}
export interface LocalizationQuickCheckOptions {
  language?: string;
  taxonomy?: Record<string, { type?: string }>;
  localizable?: boolean;
}
export interface LocalizationQuickCheckResult {
  issues: LocalizationQuickCheckIssue[];
  checkedEntries: number;
  taxonomyChecked: boolean;
  complete: boolean;
}

const MAX_ENTRIES = 256, MAX_ISSUES = 256, MAX_TEXT = 65536, MAX_CRITERIA = 16384, MAX_TOTAL = 2 * 1024 * 1024;
const MAX_TOKENS = 4096, MAX_DEPTH = 64;
type Token = { kind: 'word' | 'string' | 'number' | 'symbol'; value: string; offset: number };
type Operand = { field?: string; literal?: 'string' | 'number' | 'boolean' | 'null'; items?: Operand[] };
type Report = (code: string, severity: 'error' | 'warning', en: string, ru: string,
  details?: Pick<LocalizationQuickCheckIssue, 'field' | 'placeholderDifference'>) => void;
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const fieldName = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/** Known authoring scaffolds, not arbitrary occurrences of words such as TODO. */
export function isUnfilledLocalizationText(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const text = value.trim().replace(/\s+/g, ' ');
  return /^(?:замени эти слова на описание(?=\s|[.!:]|$)|replace these words with a description\b|автор забыл задать (?:описание|локализацию)(?=\s|[.!:]|$)|the author forgot to set (?:the )?(?:description|localization)\b|заполните описание(?:\s|[.!:]|$)|fill (?:in )?(?:the )?description(?:\s|[.!:]|$))/iu.test(text) || /<\s*(?:\.{3}|…)\s*>/.test(text);
}

/** Authoring convention, not a language/grammar verdict. Never a save blocker. */
function inspectProse(value: string, locale: 'ru' | 'en', report: Report): void {
  if (!value.trim() || isUnfilledLocalizationText(value)) return;
  // Do not mistake taxonomy dots, URLs, inline code, versions or filenames for
  // sentence boundaries. Placeholder syntax is validated independently below.
  const prose = value.replace(/\{[^{}]*\}/g, 'FIELD')
    .replace(/`[^`]*`/g, 'TOKEN')
    // Mask abbreviations before dotted identifiers: otherwise e.g. becomes
    // TOKEN. and its remaining dot looks like a sentence boundary.
    .replace(/(?<![\p{L}\p{N}_.])(?:e\.g\.|i\.e\.|etc\.|(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs)\.|т\.\s?е\.|т\.\s?д\.|т\.\s?п\.)(?![\p{L}\p{N}_])/giu, 'ABBR')
    .replace(/(?<![\p{L}\p{N}_.])(?:г|гг|стр|рис|им|др)\.(?![\p{L}\p{N}_])/giu, 'ABBR')
    .replace(/(?<![\p{L}\p{N}_.])(?:[A-ZА-ЯЁ]\.){2,}(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_.])[A-ZА-ЯЁ]\.(?=\s+[A-ZА-ЯЁ])/gu, 'ABBR')
    .replace(/\S+/g, token => {
      let start = 0, end = token.length;
      while (start < end && '"\'«“‘(['.includes(token[start])) start++;
      while (end > start && '"\'»”’)].!?…,;:'.includes(token[end - 1])) end--;
      const core = token.slice(start, end), suffix = token.slice(end);
      const parts = core.split('.');
      const identifier = /^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+$/.test(core) &&
        (parts.length >= 3 || parts.every(part => part === part.toLowerCase()) || /[_\d]|[a-z][A-Z]/.test(parts[0]));
      return identifier || /^(?:https?:\/\/|www\.)/i.test(core) || /^[\w.+-]+@[\w.-]+\.[a-z]+$/i.test(core)
        ? 'TOKEN' + suffix : token;
    })
    .replace(/\b(?:\d+\.)+\d+\b|\b[\w-]+\.(?:exe|dll|sys|com|net|org|json|yaml|txt|log)\b/gi, 'TOKEN');
  if ((prose.match(/[A-Za-zА-Яа-яЁё]+/g) ?? []).length < 2) return;
  // A final-dot convention applies only to multiple sentences, not multiple
  // words. Scan punctuation first to keep long drafts linear; a newline alone
  // is not a boundary. Accept quotes, CRLF and missing spaces between sentences.
  const multipleSentences = [...prose.matchAll(/[.!?…][\s"'»”’\)\]«“‘\(\[]*[A-ZА-ЯЁ0-9]/gu)]
    .some(match => /[\p{L}\p{N}]/u.test(prose.slice(0, match.index)));
  const trimmed = value.trim();
  let end = trimmed.length;
  while (end && '"\'»”’)]'.includes(trimmed[end - 1])) end--;
  const ending = trimmed.slice(0, end).trimEnd();
  if (multipleSentences && locale === 'en' && !/[.!?…]$/u.test(ending)) report('prose-en-ending', 'warning',
    'EN: end the last sentence with a full stop.',
    'EN: поставьте точку в конце последнего предложения.');
  const finalAbbreviation = /(?:т\.\s?[едп]\.|(?:^|[^\p{L}])(?:г|гг|стр|рис|им|др)\.)["'»”’\)\]]*$/iu.test(value.trim());
  if (multipleSentences && locale === 'ru' && !finalAbbreviation && /(?<!\.)\.$/u.test(ending)) report('prose-ru-ending', 'warning',
    'RU: remove the final full stop.',
    'RU: уберите точку в конце последнего предложения.');
  // Scan punctuation first: an unanchored greedy word matcher would be quadratic
  // for a long word without punctuation in an untrusted draft.
  const missingSpace = [...prose.matchAll(/[.!?]["'»”’\)\]]*[A-ZА-ЯЁ][a-zа-яё]/gu)]
    .some(match => /[A-Za-zА-Яа-яЁё]{2}$/u.test(prose.slice(Math.max(0, match.index - 2), match.index)));
  if (missingSpace) report('prose-sentence-spacing', 'warning',
    'Add a space between sentences.',
    'Добавьте пробел между предложениями.');
}

function inspectCriteria(text: string, taxonomy: LocalizationQuickCheckOptions['taxonomy'], issue: Report): void {
  const tokens: Token[] = [], brackets: string[] = [];
  const matching: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  let offset = 0, unsupported = false, lexicalFailure = false;
  const lexical = (code: string, en: string, ru: string) => { issue(code, 'error', en, ru); lexicalFailure = true; };
  while (offset < text.length) {
    const start = offset, char = text[offset];
    if (/\s/.test(char)) { offset++; continue; }
    if (char === '#' || text.slice(offset, offset + 2) === '//') {
      while (offset < text.length && text[offset] !== '\n') offset++;
      continue;
    }
    if (text.slice(offset, offset + 2) === '/*') {
      const end = text.indexOf('*/', offset + 2);
      if (end < 0) { lexical('criteria-unclosed-comment', 'The criterion has an unterminated comment.', 'В критерии не закрыт комментарий.'); break; }
      offset = end + 2; continue;
    }
    if (char === '"' || char === "'") {
      const quote = char; offset++; let closed = false;
      while (offset < text.length) {
        if (text[offset] === '\\') { offset += 2; continue; }
        if (text[offset++] === quote) { closed = true; break; }
      }
      if (!closed) lexical('criteria-unterminated-string', 'The criterion has an unterminated quoted string.', 'В критерии не закрыта строка в кавычках.');
      tokens.push({ kind: 'string', value: text.slice(start, offset), offset: start });
    } else {
      const number = /^(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i.exec(text.slice(offset));
      const word = /^\$?[A-Za-z_][\w.]*(?:::[A-Za-z_][\w.]*)*/.exec(text.slice(offset));
      if (number) { offset += number[0].length; tokens.push({ kind: 'number', value: number[0], offset: start }); }
      else if (word) { offset += word[0].length; tokens.push({ kind: 'word', value: word[0], offset: start }); }
      else {
        const operator = /^(?:==|!=|<=|>=|&&|\|\||[=<>+\-*/%!(),\[\]{}])/.exec(text.slice(offset));
        const value = operator?.[0] || char; offset += value.length;
        tokens.push({ kind: 'symbol', value, offset: start });
        if (!operator || '{}'.includes(value)) unsupported = true;
        if ('([{'.includes(value)) {
          brackets.push(value);
          if (brackets.length > MAX_DEPTH) { issue('limit-reached', 'warning', 'The criterion is too deeply nested for Quick check.', 'Критерий слишком глубоко вложен для быстрой проверки.'); return; }
        } else if (matching[value] && brackets.pop() !== matching[value]) {
          lexical('criteria-unbalanced', `Unmatched bracket "${value}" in the criterion.`, `В критерии не согласована скобка «${value}».`);
        }
      }
    }
    if (tokens.length >= MAX_TOKENS) { issue('limit-reached', 'warning', 'The criterion has too many tokens for Quick check.', 'В критерии слишком много элементов для быстрой проверки.'); return; }
  }
  if (brackets.length) lexical('criteria-unbalanced', 'The criterion has unclosed brackets.', 'В критерии не закрыты скобки.');
  if (lexicalFailure) return;
  if (!tokens.length) { issue('empty-criteria', 'error', 'The criterion contains no expression.', 'В критерии нет выражения.'); return; }
  if (unsupported) {
    issue('criteria-unsupported-syntax', 'warning', 'This criterion uses syntax outside Quick check; validate it with the SDK.', 'В критерии есть синтаксис вне возможностей быстрой проверки; проверьте его через SDK.');
    return;
  }
  const priority: Record<string, number> = { or: 10, '||': 10, and: 20, '&&': 20,
    '=': 30, '==': 30, '!=': 30, '<': 30, '>': 30, '<=': 30, '>=': 30, in: 30, match: 30,
    contains: 30, startswith: 30, endswith: 30, like: 30, '+': 40, '-': 40, '*': 50, '/': 50, '%': 50 };
  let cursor = 0, failed = false;
  const syntax = (code: string, en: string, ru: string) => { if (!failed) issue(code, 'error', en, ru); failed = true; };
  const warnUnsupported = () => { if (!failed) issue('criteria-unsupported-syntax', 'warning',
    'Quick check cannot fully interpret this criterion; validate it with the SDK.', 'Быстрая проверка не может полностью разобрать критерий; проверьте его через SDK.'); failed = true; };
  const compare = (left: Operand, right: Operand) => {
    if (!taxonomy) return;
    if (right.items) { for (const item of right.items) compare(left, item); return; }
    for (const [field, literal] of [[left.field, right.literal], [right.field, left.literal]]) {
      if (!field || !literal || !own(taxonomy, field)) continue;
      const type = taxonomy[field]?.type?.toLowerCase();
      // Match TaxonomyHelper's established criterion contract: Number is the
      // numeric family; IPAddress/enums (including omitted enum type) are not.
      if (type === 'number' && literal === 'string' || type !== 'number' && literal === 'number') issue('criteria-type-mismatch', 'error',
        `Field "${field}" (${taxonomy[field].type || 'non-number'}) is compared to a ${literal} literal.`, `Поле «${field}» (${taxonomy[field].type || 'нечисловое'}) сравнивается с литералом типа ${literal === 'number' ? 'число' : 'строка'}.`);
    }
  };
  const expression = (minimum = 0, depth = 0): Operand => {
    if (failed) return {};
    if (depth > MAX_DEPTH) { warnUnsupported(); return {}; }
    const token = tokens[cursor++];
    if (!token) { syntax('criteria-missing-operand', 'An operand is missing after an operator.', 'После оператора отсутствует операнд.'); return {}; }
    const lower = token.value.toLowerCase();
    let left: Operand = {};
    if (['not', '!', '+', '-'].includes(lower)) left = expression(60, depth + 1);
    else if (token.value === '(') {
      if (tokens[cursor]?.value === ')') { syntax('criteria-missing-operand', 'Empty parentheses are not a criterion expression.', 'Пустые скобки не являются выражением критерия.'); return {}; }
      left = expression(0, depth + 1);
      if (tokens[cursor++]?.value !== ')') { syntax('criteria-missing-operator', 'An operator or closing parenthesis is missing.', 'Отсутствует оператор или закрывающая скобка.'); return {}; }
    } else if (token.value === '[') {
      const items: Operand[] = [];
      while (!failed && tokens[cursor]?.value !== ']') {
        items.push(expression(0, depth + 1));
        if (tokens[cursor]?.value === ',') { cursor++; if (tokens[cursor]?.value === ']') { warnUnsupported(); break; } }
        else break;
      }
      if (!failed && tokens[cursor++]?.value !== ']') syntax('criteria-missing-operator', 'An array element separator is missing.', 'Отсутствует разделитель элементов списка.');
      left = { items };
    } else if (token.kind === 'word' && tokens[cursor]?.value === '(' && !['and', 'or', 'in'].includes(lower)) {
      cursor++;
      while (!failed && tokens[cursor]?.value !== ')') {
        expression(0, depth + 1);
        if (tokens[cursor]?.value === ',') { cursor++; if (tokens[cursor]?.value === ')') { warnUnsupported(); break; } }
        else break;
      }
      if (!failed && tokens[cursor++]?.value !== ')') syntax('criteria-missing-operator', 'A function argument separator is missing.', 'Отсутствует разделитель аргументов функции.');
    } else if (token.kind === 'string') left = { literal: 'string' };
    else if (token.kind === 'number') left = { literal: 'number' };
    else if (['true', 'false', 'null'].includes(lower)) left = { literal: lower === 'null' ? 'null' : 'boolean' };
    else if (token.kind === 'word' && !own(priority, lower) && lower !== 'not') {
      left = { field: token.value };
      if (taxonomy && fieldName.test(token.value) && !own(taxonomy, token.value)) issue('criteria-unknown-field', 'error',
        `Criterion field "${token.value}" is absent from the taxonomy.`, `Поле критерия «${token.value}» отсутствует в таксономии.`, { field: token.value });
      if (!fieldName.test(token.value)) warnUnsupported();
    } else { syntax('criteria-missing-operand', `An operand is missing before "${token.value}".`, `Перед «${token.value}» отсутствует операнд.`); return {}; }
    while (!failed && cursor < tokens.length) {
      let operator = tokens[cursor].value.toLowerCase(), width = 1;
      if (operator === 'not' && tokens[cursor + 1]?.value.toLowerCase() === 'in') { operator = 'in'; width = 2; }
      const binding = own(priority, operator) ? priority[operator] : undefined;
      if (binding === undefined || binding < minimum) break;
      cursor += width;
      const right = expression(binding + 1, depth + 1);
      if (binding === 30) compare(left, right);
      left = {};
    }
    return left;
  };
  expression();
  if (!failed && cursor < tokens.length) {
    const next = tokens[cursor];
    if (next.kind !== 'word' || taxonomy && own(taxonomy, next.value)) syntax('criteria-missing-operator',
      `An operator is missing before "${next.value}".`, `Перед «${next.value}» отсутствует оператор.`);
    else warnUnsupported();
  }
}

export function inspectLocalizationDraft(draft: LocalizationQuickCheckDraft, options: LocalizationQuickCheckOptions = {}): LocalizationQuickCheckResult {
  const issues: LocalizationQuickCheckIssue[] = [], russian = /^ru(?:-|$)/i.test(options.language || '');
  let remaining = MAX_TOTAL, complete = true, checkedEntries = 0;
  const seenIssues = new Set<string>();
  const add = (scope: Pick<LocalizationQuickCheckIssue, 'target' | 'index' | 'localizationId' | 'language' | 'relatedTarget'>): Report => (code, severity, en, ru, details) => {
    const key = JSON.stringify([code, scope.target, scope.index, scope.language, en]);
    if (seenIssues.has(key)) return;
    seenIssues.add(key);
    if (issues.length >= MAX_ISSUES) { complete = false; return; }
    issues.push({ code, severity, ...scope, ...details, message: (russian ? ru : en).slice(0, 2048) });
    if (code === 'limit-reached' || code === 'criteria-unsupported-syntax') complete = false;
  };
  const text = (value: unknown, cap: number, report: Report) => {
    if (value === null || value === undefined) return '';
    if (typeof value !== 'string') { report('draft-shape', 'error', 'Expected editable text, not an object or another value.', 'Ожидается редактируемый текст, а не объект или значение другого типа.'); return ''; }
    const limit = Math.min(cap, remaining);
    if (value.length > limit) report('limit-reached', 'warning', 'Only part of this text was checked.', 'Проверена только часть текста.');
    const result = value.slice(0, limit); remaining -= result.length; return result;
  };
  const templates = (value: string, report: Report): { fields: Set<string>; outside: string; valid: boolean } => {
    const fields = new Set<string>(); let outside = '', start = -1, depth = 0, valid = true;
    for (let index = 0; index < value.length; index++) {
      const char = value[index];
      if (char === '{') {
        if (depth++) { report('placeholder-nested', 'error', 'A placeholder contains nested braces.', 'Внутри подстановки есть вложенные фигурные скобки.'); valid = false; }
        else start = index;
      } else if (char === '}') {
        if (!depth) { report('placeholder-unbalanced', 'error', 'Closing placeholder brace has no matching opening brace.', 'Закрывающей скобке подстановки не соответствует открывающая.'); valid = false; continue; }
        if (--depth) continue;
        const field = value.slice(start + 1, index);
        if (/\s/.test(field)) { report('placeholder-whitespace', 'error', `Whitespace is not allowed inside placeholder "{${field}}".`, `Внутри подстановки «{${field}}» не допускаются пробелы.`); valid = false; }
        else if (!fieldName.test(field)) { report('placeholder-malformed', 'error', `Malformed placeholder "{${field}}". Use a taxonomy field name.`, `Некорректная подстановка «{${field}}». Укажите имя поля таксономии.`); valid = false; }
        else {
          fields.add(field);
          if (options.taxonomy && !own(options.taxonomy, field)) report('placeholder-unknown-field', 'error',
            `Placeholder field "${field}" is absent from the taxonomy.`, `Поле подстановки «${field}» отсутствует в таксономии.`, { field });
        }
      } else if (!depth) outside += char;
    }
    if (depth) { report('placeholder-unbalanced', 'error', 'A placeholder is missing its closing brace.', 'У подстановки отсутствует закрывающая фигурная скобка.'); valid = false; }
    return { fields, outside, valid };
  };
  const data = draft && typeof draft === 'object' ? draft : {} as LocalizationQuickCheckDraft;
  for (const [locale, value] of [['ru', data.RuDescription], ['en', data.EnDescription]] as const) {
    const report = add({ target: 'description', language: locale });
    const description = text(value, MAX_TEXT, report);
    if (isUnfilledLocalizationText(description)) report('unfilled-localization-template', 'error', 'The rule description still contains an authoring-template instruction or unfinished marker. Replace it with the actual description.', 'В описании правила осталась инструкция из шаблона или незаполненная заглушка. Замените её настоящим описанием.');
    if (!description.trim()) report('empty-description', 'warning', `${locale.toUpperCase()} rule description is empty; this can remain a draft.`, `Описание правила ${locale.toUpperCase()} пустое; его можно оставить черновиком.`);
    if (locale === 'en' && /[\u0400-\u052f]/.test(description)) report('cyrillic-in-en', 'warning', 'The English rule description contains Cyrillic text.', 'В английском описании правила есть кириллица.');
    if (typeof value === 'string' && description.length === value.length) inspectProse(description, locale, report);
  }
  if (options.localizable === false) return { issues, checkedEntries, taxonomyChecked: !!options.taxonomy, complete };
  const arrays = ['Criteria', 'RuLocalizations', 'EnLocalizations', 'LocalizationIds'] as const;
  for (const key of arrays) if (data[key] !== undefined && !Array.isArray(data[key])) add({ target: 'criteria' })('draft-shape', 'error', `Draft property "${key}" must be a list.`, `Свойство черновика «${key}» должно быть списком.`);
  const list = (key: typeof arrays[number]): unknown[] => Array.isArray(data[key]) ? data[key] : [];
  const criteria = list('Criteria'), ru = list('RuLocalizations'), en = list('EnLocalizations'), ids = list('LocalizationIds');
  const total = Math.max(criteria.length, ru.length, en.length, ids.length);
  if (total > MAX_ENTRIES) add({ target: 'criteria' })('limit-reached', 'warning', `Quick check inspects at most ${MAX_ENTRIES} entries.`, `Быстрая проверка просматривает не больше ${MAX_ENTRIES} записей.`);
  const knownCriteria = new Map<string, number>(), knownIds = new Map<string, number>();
  for (let index = 0; index < Math.min(total, MAX_ENTRIES); index++) {
    if (!remaining) { add({ target: 'criteria', index })('limit-reached', 'warning', 'Draft too large to check all entries.', 'Размер черновика превышает предел проверки.'); break; }
    const idValue = ids[index];
    const localizationId = typeof idValue === 'string' ? idValue.trim().slice(0, 512) : undefined;
    const criterionIssue = add({ target: 'criteria', index, localizationId });
    const criterion = text(criteria[index], MAX_CRITERIA, criterionIssue).trim();
    if (!criterion) criterionIssue('empty-criteria', 'error', 'The localization criterion is empty.', 'Критерий локализации пуст.');
    else {
      if (knownCriteria.has(criterion)) criterionIssue('duplicate-criteria', 'error', `This criterion duplicates entry ${knownCriteria.get(criterion) + 1}.`, `Этот критерий повторяет запись ${knownCriteria.get(criterion) + 1}.`);
      else knownCriteria.set(criterion, index);
      inspectCriteria(criterion, options.taxonomy, criterionIssue);
    }
    if (localizationId) {
      if (knownIds.has(localizationId)) criterionIssue('duplicate-localization-id', 'error', `LocalizationId "${localizationId}" duplicates entry ${knownIds.get(localizationId) + 1}.`, `LocalizationId «${localizationId}» повторяет запись ${knownIds.get(localizationId) + 1}.`);
      else knownIds.set(localizationId, index);
    }
    const ruIssue = add({ target: 'ru', index, localizationId }), enIssue = add({ target: 'en', index, localizationId });
    const ruValue = ru[index], enValue = en[index];
    const ruText = text(ruValue, MAX_TEXT, ruIssue), enText = text(enValue, MAX_TEXT, enIssue);
    for (const [value, report] of [[ruText, ruIssue], [enText, enIssue]] as const)
      if (isUnfilledLocalizationText(value)) report('unfilled-localization-template', 'error', 'The event text still contains an authoring-template instruction or unfinished marker. Replace it with the actual localization.', 'В тексте события осталась инструкция из шаблона или незаполненная заглушка. Замените её настоящей локализацией.');
    if (!ruText.trim()) ruIssue('empty-text', 'warning', 'The RU event description is empty; this can remain a draft.', 'Текст локализации RU пуст; его можно оставить черновиком.');
    if (!enText.trim()) enIssue('empty-text', 'warning', 'The EN event description is empty; this can remain a draft.', 'Текст локализации EN пуст; его можно оставить черновиком.');
    const ruTemplate = templates(ruText, ruIssue), enTemplate = templates(enText, enIssue);
    if (ruTemplate.valid && typeof ruValue === 'string' && ruText.length === ruValue.length) inspectProse(ruText, 'ru', ruIssue);
    if (enTemplate.valid && typeof enValue === 'string' && enText.length === enValue.length) inspectProse(enText, 'en', enIssue);
    if (ruTemplate.valid && enTemplate.valid) {
      const ruOnly = [...ruTemplate.fields].filter(field => !enTemplate.fields.has(field));
      const enOnly = [...enTemplate.fields].filter(field => !ruTemplate.fields.has(field));
      if (ruOnly.length || enOnly.length) add({ target: 'en', index, localizationId, relatedTarget: 'ru' })(
        'placeholder-set-mismatch', 'warning', 'RU/EN placeholder sets differ.', 'Наборы подстановок RU/EN различаются.',
        { placeholderDifference: { ruOnly, enOnly } });
    }
    if (/[\u0400-\u052f]/.test(enTemplate.outside)) enIssue('cyrillic-in-en', 'warning', 'The EN event description contains Cyrillic text outside placeholders.', 'В тексте локализации EN есть кириллица вне подстановок.');
    checkedEntries++;
  }
  return { issues, checkedEntries, taxonomyChecked: !!options.taxonomy, complete };
}
