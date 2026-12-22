import * as fs from 'fs';
import * as path from 'path';

import { canonicalSourcePath } from './integrationBuildPlan';
import { PerformanceTrace } from '../../helpers/performanceTrace';
import { drainWithConcurrency } from '../../helpers/runWithConcurrency';

type Token = { value: string; kind: 'word' | 'string' | 'symbol' };
type InputBoundProof = {kind:'bounded'|'unknown'} | {kind:'macro';name:string} |
  {kind:'and'|'or';operands:InputBoundProof[]};
type References = {
  names: string[];
  macros: string[];
  negatedMacros: string[];
  uncertainMacros: string[];
  /** Suppressed whole-rule boolean fallback needs a proof for every event scope. */
  inputScopes?: InputBoundProof[];
  producerPredicate: boolean;
  unknown: boolean;
};
type Source = {
  file: string;
  directory: string;
  packagePath?: string;
  name: string;
  tokens?: Token[];
  cachedRule?: CachedRule;
  references?: References;
};
type CachedRule = { code: string; name?: string; references?: References };
type CachedSourceFile = {
  signature: string;
  cost: number;
  bytes: number;
  rule?: CachedRule;
  macros?: { name: string; tokens: Token[] }[];
};

export interface CorrelationDependencyResult {
  rulePaths: string[];
  fallbackReasons: string[];
}

/** Small lexical scanner: comments and quoted text never become executable references. */
function tokenize(code: string): Token[] {
  const tokens: Token[] = [];
  let offset = 0;
  while (offset < code.length) {
    const char = code[offset];
    if (/\s/.test(char)) {
      offset++;
      continue;
    }
    if (char === '#' || code.slice(offset, offset + 2) === '//') {
      while (offset < code.length && code[offset] !== '\n') {
        offset++;
      }
      continue;
    }
    if (code.slice(offset, offset + 2) === '/*') {
      const end = code.indexOf('*/', offset + 2);
      offset = end === -1 ? code.length : end + 2;
      continue;
    }
    if (char === '"' || char === "'") {
      const quote = char;
      let value = '';
      offset++;
      while (offset < code.length && code[offset] !== quote) {
        if (code[offset] === '\\' && offset + 1 < code.length) {
          offset++;
        }
        value += code[offset++];
      }
      offset++;
      tokens.push({ value, kind: 'string' });
      continue;
    }
    const word = /^[\w$]+/.exec(code.slice(offset));
    if (word) {
      tokens.push({ value: word[0], kind: 'word' });
      offset += word[0].length;
      continue;
    }
    const pair = code.slice(offset, offset + 2);
    const symbol = ['==', '!=', '::', '<=', '>='].includes(pair) ? pair : char;
    tokens.push({ value: symbol, kind: 'symbol' });
    offset += symbol.length;
  }
  return tokens;
}

function value(tokens: Token[], index: number): string {
  return tokens[index]?.value;
}
function isWord(tokens: Token[], index: number, word: string): boolean {
  return tokens[index]?.kind === 'word' && value(tokens, index).toLowerCase() === word;
}

/** Negated operands are exclusions, not a list of required producers. */
function negatedTokens(tokens: Token[]): Set<number> {
  const negated = new Set<number>();
  for (let index = 0; index < tokens.length; index++) {
    if (!isWord(tokens, index, 'not')) continue;
    let parentheses = 0;
    let brackets = 0;
    const grouped = value(tokens, index + 1) === '(';
    for (let cursor = index + 1; cursor < tokens.length; cursor++) {
      const symbol = tokens[cursor].kind === 'symbol' ? value(tokens, cursor) : undefined;
      if (parentheses === 0 && brackets === 0 && (
        isWord(tokens, cursor, 'and') || isWord(tokens, cursor, 'or') ||
        ['}', ')', ';'].includes(symbol)
      )) break;
      negated.add(cursor);
      if (symbol === '(') parentheses++;
      if (symbol === '[') brackets++;
      if (symbol === ']') brackets--;
      if (symbol === ')') {
        parentheses--;
        if (grouped && parentheses === 0) break;
      }
    }
  }
  return negated;
}

/** Only macros inside an alternative inherit that alternative's uncertainty.
 * A separate AND guard is not weakened by OR inside a sibling operand.
 */
function uncertainMacroCalls(tokens: Token[]): string[] {
  const uncertain=new Set<string>(), pending=[tokens];
  const collect=(scope:Token[])=>{
    for(let index=0;index<scope.length;index++)
      if(isWord(scope,index,'filter') && value(scope,index+1)==='::' && scope[index+2]?.kind==='word')
        uncertain.add(value(scope,index+2));
  };
  while(pending.length){
    const scope=pending.pop();
    let depth=0, wrapped=scope[0]?.kind==='symbol' && value(scope,0)==='(';
    const alternatives:number[]=[],conjuncts:number[]=[];
    for(let index=0;index<scope.length;index++){
      if(scope[index].kind==='symbol'){
        if(['(','[','{'].includes(value(scope,index)))depth++;
        if([')',']','}'].includes(value(scope,index)))depth--;
      }
      if(!depth){
        if(index<scope.length-1)wrapped=false;
        if(isWord(scope,index,'or'))alternatives.push(index);
        if(isWord(scope,index,'and'))conjuncts.push(index);
      }
    }
    if(wrapped && depth===0){pending.push(scope.slice(1,-1));continue;}
    if(alternatives.length){collect(scope);continue;}
    if(conjuncts.length){
      const boundaries=[-1,...conjuncts,scope.length];
      for(let index=1;index<boundaries.length;index++)pending.push(scope.slice(boundaries[index-1]+1,boundaries[index]));
      continue;
    }
    if(isWord(scope,0,'not')){pending.push(scope.slice(1));continue;}
    // Unsupported nested expressions do not establish a narrower context.
    if(scope.some((_,index)=>isWord(scope,index,'or')))collect(scope);
  }
  return [...uncertain];
}

/** A small sufficient proof, not a general XP evaluator. Unknown syntax never
 * proves that a filter excludes unnamed correlation producers.
 */
function inputBoundProof(tokens:Token[],level=0):InputBoundProof {
  const unknown:InputBoundProof={kind:'unknown'};
  if(!tokens.length || level>=64)return unknown;
  let depth=0,wrapped=tokens[0]?.kind==='symbol' && value(tokens,0)==='(';
  const alternatives:number[]=[],conjuncts:number[]=[];
  for(let index=0;index<tokens.length;index++){
    if(tokens[index].kind==='symbol'){
      if(['(','[','{'].includes(value(tokens,index)))depth++;
      if([')',']','}'].includes(value(tokens,index)))depth--;
      if(depth<0)return unknown;
    }
    if(!depth){
      if(index<tokens.length-1)wrapped=false;
      if(isWord(tokens,index,'or'))alternatives.push(index);
      if(isWord(tokens,index,'and'))conjuncts.push(index);
    }
  }
  if(depth)return unknown;
  if(wrapped)return inputBoundProof(tokens.slice(1,-1),level+1);
  for(const [kind,indices]of [['or',alternatives],['and',conjuncts]] as const){
    if(!indices.length)continue;
    const boundaries=[-1,...indices,tokens.length];
    return {kind,operands:boundaries.slice(1).map((end,index)=>inputBoundProof(tokens.slice(boundaries[index]+1,end),level+1))};
  }
  if(isWord(tokens,0,'not'))return unknown;
  const field=(parts:Token[])=>parts.length===1 && isWord(parts,0,'correlation_name') ||
    parts.length===4 && isWord(parts,0,'lower') && value(parts,1)==='(' &&
      isWord(parts,2,'correlation_name') && value(parts,3)===')';
  const literal=(token:Token)=>token?.kind==='string' && /^[A-Za-z_]\w*$/.test(token.value) ||
    token?.kind==='word' && token.value.toLowerCase()==='null';
  const equal=tokens.findIndex(token=>token.kind==='symbol' && token.value==='==');
  if(equal>=0 && (field(tokens.slice(0,equal)) && tokens.length===equal+2 && literal(tokens[equal+1]) ||
      equal===1 && literal(tokens[0]) && field(tokens.slice(2))))return {kind:'bounded'};
  if(isWord(tokens,0,'in_list') && value(tokens,1)==='(' && value(tokens,2)==='[' && value(tokens,tokens.length-1)===')'){
    let cursor=3,count=0;
    while(literal(tokens[cursor])){
      count++;cursor++;
      if(value(tokens,cursor)!==',')break;
      cursor++;
    }
    if(count && value(tokens,cursor)===']' && value(tokens,cursor+1)===',' && field(tokens.slice(cursor+2,-1)))
      return {kind:'bounded'};
  }
  if(isWord(tokens,0,'filter') && value(tokens,1)==='::' && tokens[2]?.kind==='word' &&
      value(tokens,3)==='(' && value(tokens,tokens.length-1)===')'){
    let parentheses=0;
    for(let index=3;index<tokens.length;index++){
      if(tokens[index].kind!=='symbol')continue;
      if(value(tokens,index)==='(')parentheses++;
      if(value(tokens,index)===')' && --parentheses===0 && index!==tokens.length-1)return unknown;
    }
    if(parentheses===0)return {kind:'macro',name:value(tokens,2)};
  }
  return unknown;
}

function parseReferenceExpression(tokens: Token[]): References {
  const names = new Set<string>();
  const macros = new Set<string>();
  const negatedMacros = new Set<string>();
  const negated = negatedTokens(tokens);
  const recognized = new Set<number>();
  let unknown = false;
  const producerPredicate = tokens.some(
    (token, index) =>
      token.kind === 'word' && token.value.toLowerCase() === 'correlation_name' &&
      value(tokens, index + 1) !== '='
  );
  // Negation/disjunction can admit producers not named by a positive literal predicate.
  // Deliberately over-approximate rather than pretending this scanner is a boolean AST.
  if (
    producerPredicate &&
    tokens.some(
      (token) => token.kind === 'word' && ['not', 'or'].includes(token.value.toLowerCase())
    )
  ) {
    unknown = true;
  }
  const endsLiteral = (index: number): boolean =>
    !tokens[index] ||
    ['and', 'or'].includes(value(tokens, index)?.toLowerCase()) ||
    ['}', ')', ',', ']'].includes(value(tokens, index));
  const addName = (token: Token): void => {
    if (token?.kind !== 'string' || !/^[A-Za-z_][\w]*$/.test(token.value)) {
      unknown = true;
      return;
    }
    names.add(token.value);
  };
  const fieldAt = (index: number): { field: number; end: number } | undefined => {
    if (isWord(tokens, index, 'correlation_name')) {
      return { field: index, end: index + 1 };
    }
    if (
      isWord(tokens, index, 'lower') &&
      value(tokens, index + 1) === '(' &&
      isWord(tokens, index + 2, 'correlation_name') &&
      value(tokens, index + 3) === ')'
    ) {
      return { field: index + 2, end: index + 4 };
    }
    return undefined;
  };
  for (let index = 0; index < tokens.length; index++) {
    if (
      isWord(tokens, index, 'filter') &&
      value(tokens, index + 1) === '::' &&
      tokens[index + 2]?.kind === 'word'
    ) {
      (negated.has(index) ? negatedMacros : macros).add(value(tokens, index + 2));
    }
    const field = fieldAt(index);
    if (field && value(tokens, field.end) === '==') {
      recognized.add(field.field);
      if (negated.has(field.field)) {
        unknown = true;
      } else if (!endsLiteral(field.end + 2)) {
        unknown = true;
      } else if (!isWord(tokens, field.end + 1, 'null')) {
        addName(tokens[field.end + 1]);
      }
    }
    if (tokens[index]?.kind === 'string' && value(tokens, index + 1) === '==') {
      const reverseField = fieldAt(index + 2);
      if (reverseField) {
        recognized.add(reverseField.field);
        if (negated.has(reverseField.field)) {
          unknown = true;
        } else if (endsLiteral(reverseField.end)) {
          addName(tokens[index]);
        } else {
          unknown = true;
        }
      }
    }
    // A correlation_name assignment in emit is not a producer predicate.
    if (isWord(tokens, index, 'correlation_name') && value(tokens, index + 1) === '=') {
      recognized.add(index);
    }
    if (
      !isWord(tokens, index, 'in_list') ||
      value(tokens, index + 1) !== '(' ||
      value(tokens, index + 2) !== '['
    ) {
      continue;
    }
    const literals: Token[] = [];
    let cursor = index + 3;
    let validList = true;
    while (cursor < tokens.length && value(tokens, cursor) !== ']') {
      if (tokens[cursor].kind === 'string') {
        literals.push(tokens[cursor]);
      } else if (value(tokens, cursor) !== ',') {
        validList = false;
      }
      cursor++;
    }
    if (value(tokens, cursor + 1) !== ',') {
      continue;
    }
    const listField = fieldAt(cursor + 2);
    if (listField && value(tokens, listField.end) === ')') {
      recognized.add(listField.field);
      if (negated.has(index) || negated.has(listField.field)) {
        unknown = true;
        continue;
      }
      if (!validList) {
        unknown = true;
      }
      literals.forEach(addName);
    }
  }
  tokens.forEach((token, index) => {
    if (
      token.kind === 'word' &&
      token.value.toLowerCase() === 'correlation_name' &&
      !recognized.has(index)
    ) {
      unknown = true;
    }
  });
  return {
    names: [...names], macros: [...macros], negatedMacros: [...negatedMacros],
    // A macro may hide the only producer predicate in an OR branch. Carry its
    // uncertain context until traversal establishes whether it has producers.
    uncertainMacros: uncertainMacroCalls(tokens),
    producerPredicate, unknown
  };
}

/** Rule composition and emit code are not boolean branches of an event filter. */
function parseReferences(tokens: Token[]): References {
  const scopes: Token[][] = [], outside: Token[] = [];
  for (let index = 0; index < tokens.length; index++) {
    if (!isWord(tokens,index,'filter') || tokens[index+1]?.kind !== 'symbol' || value(tokens,index+1) !== '{') {
      outside.push(tokens[index]);continue;
    }
    // Only a standalone event-filter body is separable. Anonymous filter blocks
    // embedded in a boolean/grouped expression keep the whole-expression guard.
    if(isWord(tokens,index-1,'not') || tokens[index-1]?.kind==='symbol' && value(tokens,index-1)==='(')
      return parseReferenceExpression(tokens);
    let end=index+2, depth=1;
    for (;end<tokens.length && depth;end++) {
      if(tokens[end].kind !== 'symbol')continue;
      if(value(tokens,end)==='{')depth++;
      if(value(tokens,end)==='}')depth--;
    }
    // Unsupported/unclosed syntax retains the older whole-expression fallback.
    if(depth)return parseReferenceExpression(tokens);
    if(['or','and','not'].some(operator=>isWord(tokens,end,operator)) ||
      tokens[end]?.kind==='symbol' && value(tokens,end)===')')return parseReferenceExpression(tokens);
    scopes.push(tokens.slice(index+2,end-1));index=end-1;
  }
  if(!scopes.length)return parseReferenceExpression(tokens);
  const references=[...scopes,outside].map(parseReferenceExpression);
  const merged=(field:'names'|'macros'|'negatedMacros'|'uncertainMacros')=>[...new Set(references.flatMap(reference=>reference[field]))];
  const producerPredicate=references.some(reference=>reference.producerPredicate),unknown=references.some(reference=>reference.unknown);
  const suppressedBoolean=!unknown && (producerPredicate || merged('macros').length>0 || merged('negatedMacros').length>0) &&
    tokens.some((_,index)=>isWord(tokens,index,'or') || isWord(tokens,index,'not'));
  return {names:merged('names'),macros:merged('macros'),negatedMacros:merged('negatedMacros'),uncertainMacros:merged('uncertainMacros'),
    producerPredicate,unknown,inputScopes:suppressedBoolean?scopes.map(scope=>inputBoundProof(scope)):undefined};
}

/** One immutable, per-dialog/batch index; no content models or recursive directory searches. */
export class CorrelationDependencyResolver {
  // Keep lexical work, not a resolver/cancellation token. Every new run still
  // enumerates and stats the real tree, including additions and deletions.
  private static readonly fileCache = new Map<string, CachedSourceFile>();
  private static fileCacheCost = 0;
  private static readonly MAX_CACHE_COST = 32 * 1024 * 1024;
  private static readonly MAX_CACHE_FILES = 4096;
  private rules = new Map<string, Source[]>();
  private macros = new Map<string, Source[]>();
  private rulesByDirectory = new Map<string, Source[]>();
  private statistics = { sourceFiles: 0, cachedSources: 0, sourceBytesRead: 0 };
  private constructor(
    private root: string,
    private checkCancellation: () => void
  ) {}

  private static signature(stat: fs.Stats): string {
    return `${stat.dev}|${stat.ino}|${stat.size}|${stat.mtimeMs}|${stat.ctimeMs}`;
  }

  private static async readSource(file: string): Promise<{ file: CachedSourceFile; reused: boolean }> {
    const key = canonicalSourcePath(file);
    for (let attempt = 0; attempt < 2; attempt++) {
      const signature = this.signature(await fs.promises.stat(file));
      const cached = this.fileCache.get(key);
      if (cached?.signature === signature) {
        this.fileCache.delete(key);
        this.fileCache.set(key, cached);
        return { file: cached, reused: true };
      }
      const code = await fs.promises.readFile(file, 'utf8');
      const tokens = tokenize(code);
      if (signature !== this.signature(await fs.promises.stat(file))) continue;
      const bytes = Buffer.byteLength(code);
      const parsed: CachedSourceFile = { signature, bytes, cost: bytes * 2 };
      if (/\.co$/i.test(file)) {
        const declaration = tokens.findIndex((token, index) =>
          token.kind === 'word' && token.value.toLowerCase() === 'rule' &&
          value(tokens, index + 2) === ':');
        // Only a handful of rules is usually reachable. Retain text and the
        // declaration, not token arrays for every unrelated full-KB rule.
        parsed.rule = { code, name: declaration >= 0 ? value(tokens, declaration + 1) : undefined };
      } else {
        parsed.macros = [];
        for (let index = 0; index < tokens.length; index++) {
          if (!isWord(tokens, index, 'filter') || tokens[index + 1]?.kind !== 'word' ||
              value(tokens, index + 2) !== '(') continue;
          let start = index + 3;
          while (start < tokens.length && value(tokens, start) !== '{') start++;
          let end = start + 1;
          let depth = 1;
          while (end < tokens.length && depth > 0) {
            if (tokens[end].kind === 'symbol' && value(tokens, end) === '{') depth++;
            if (tokens[end].kind === 'symbol' && value(tokens, end) === '}') depth--;
            end++;
          }
          const body = tokens.slice(start + 1, end - 1);
          parsed.cost += body.reduce((sum, token) => sum + 64 + token.value.length * 2, 0);
          parsed.macros.push({ name: value(tokens, index + 1), tokens: body });
          index = end - 1;
        }
      }
      const current = this.fileCache.get(key);
      if (current) {
        this.fileCache.delete(key);
        this.fileCacheCost -= current.cost;
      }
      if (parsed.cost <= this.MAX_CACHE_COST) {
        this.fileCache.set(key, parsed);
        this.fileCacheCost += parsed.cost;
        while (this.fileCacheCost > this.MAX_CACHE_COST || this.fileCache.size > this.MAX_CACHE_FILES) {
          const oldest = this.fileCache.keys().next().value as string;
          this.fileCacheCost -= this.fileCache.get(oldest).cost;
          this.fileCache.delete(oldest);
        }
      }
      return { file: parsed, reused: false };
    }
    throw new Error(`Dependency source changed while it was being read: ${file}`);
  }

  public static async create(
    root: string,
    filtersRoot: string,
    checkCancellation: () => void = () => {}
  ): Promise<CorrelationDependencyResolver> {
    const details = { root, sourceFiles: 0, cachedSources: 0, sourceBytesRead: 0 };
    return PerformanceTrace.measure('integration.dependencies.index', async () => {
      const resolver = new CorrelationDependencyResolver(path.resolve(root), checkCancellation);
      resolver.statistics = details;
      await resolver.indexTree(root, false);
      if (canonicalSourcePath(root) !== canonicalSourcePath(filtersRoot)) {
        await resolver.indexTree(filtersRoot, true);
      }
      return resolver;
    }, details);
  }

  private add(index: Map<string, Source[]>, name: string, source: Source): void {
    const key = name.toLowerCase();
    index.set(key, [...(index.get(key) || []), source]);
  }

  private async indexTree(directory: string, common: boolean): Promise<void> {
    const pending = [path.resolve(directory)];
    const visited = new Set<string>();
    const ignoredDirectories = new Set(['tests', 'i18n', 'node_modules', '.git', '.vscode', 'out']);
    const scanDirectory = async (current: string): Promise<void> => {
      this.checkCancellation();
      const key = canonicalSourcePath(current);
      if (visited.has(key)) {
        return;
      }
      visited.add(key);
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(current, { withFileTypes: true });
      } catch (error) {
        if (common && current === path.resolve(directory) && error.code === 'ENOENT') {
          return;
        }
        throw error;
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        this.checkCancellation();
        const file = path.join(current, entry.name);
        // Do not follow directory symlinks/junctions outside this snapshot.
        if (entry.isDirectory()) {
          if (!ignoredDirectories.has(entry.name.toLowerCase())) pending.push(file);
          continue;
        }
        if (
          !entry.isFile() ||
          !/\.(co|flt)$/i.test(entry.name) ||
          (common && !/\.flt$/i.test(entry.name))
        ) {
          continue;
        }
        const indexed = await CorrelationDependencyResolver.readSource(file);
        const cached = indexed.file;
        this.statistics.sourceFiles++;
        if (indexed.reused) this.statistics.cachedSources++;
        else this.statistics.sourceBytesRead += cached.bytes;
        this.checkCancellation();
        const relative = path.relative(this.root, current);
        const packagePath = common ? undefined : path.join(this.root, relative.split(path.sep)[0]);
        if (/\.co$/i.test(entry.name)) {
          const source: Source = {
            file,
            directory: current,
            packagePath,
            name: cached.rule.name || path.basename(current),
            cachedRule: cached.rule
          };
          this.add(this.rules, source.name, source);
          const key = canonicalSourcePath(current);
          this.rulesByDirectory.set(key, [...(this.rulesByDirectory.get(key) || []), source]);
        } else {
          // A .flt can contain multiple definitions. Only index each body.
          for (const definition of cached.macros) {
            const source: Source = {
              file,
              directory: current,
              packagePath,
              name: definition.name,
              tokens: definition.tokens
            };
            this.add(this.macros, source.name, source);
          }
        }
      }
    };
    await drainWithConcurrency(pending, 16, scanDirectory);
  }

  private choose(
    index: Map<string, Source[]>,
    name: string,
    packagePath: string,
    macro = false
  ): Source | undefined {
    const candidates = index.get(name.toLowerCase()) || [];
    const local = candidates.filter(
      (source) =>
        source.packagePath &&
        canonicalSourcePath(source.packagePath) === canonicalSourcePath(packagePath)
    );
    const common = macro ? candidates.filter((source) => !source.packagePath) : [];
    const preferred = local.length > 0 ? local : common.length > 0 ? common : candidates;
    if (preferred.length > 1) {
      throw new Error(
        `Неоднозначная зависимость ${name}: ${preferred.map((source) => source.file).join(', ')}`
      );
    }
    return preferred[0];
  }

  public resolve(
    ruleDirectories: string[],
    packagePath: string,
    additionalCode?: string
  ): CorrelationDependencyResult {
    this.checkCancellation();
    const rulePaths: string[] = [];
    const fallbackReasons = new Set<string>();
    const completed = new Set<string>();
    const active = new Set<string>();
    const labels: string[] = [];
    const boundedInput=(proof:InputBoundProof,contextPackage:string,seen=new Set<string>(),budget={remaining:128}):boolean=>{
      if(--budget.remaining<0)return false;
      if(proof.kind==='bounded')return true;
      if(proof.kind==='unknown')return false;
      if(proof.kind==='and')return proof.operands.some(operand=>boundedInput(operand,contextPackage,seen,budget));
      if(proof.kind==='or')return proof.operands.length>0 && proof.operands.every(operand=>boundedInput(operand,contextPackage,seen,budget));
      if(proof.kind!=='macro')return false;
      const target=this.choose(this.macros,proof.name,contextPackage,true);
      if(!target)return false;
      const key=canonicalSourcePath(target.file)+'|'+target.name.toLowerCase()+'|'+canonicalSourcePath(contextPackage);
      if(seen.has(key))return false;
      seen.add(key);
      const result=boundedInput(inputBoundProof(target.tokens || []),contextPackage,seen,budget);
      seen.delete(key);return result;
    };
    type Frame = {
      source: Source;
      contextPackage: string;
      macro?: boolean;
      negated?: boolean;
      uncertain?: boolean;
      exit?: boolean;
    };
    const pending: Frame[] = [];
    for (const directory of ruleDirectories) {
      const sources = this.rulesByDirectory.get(canonicalSourcePath(directory)) || [];
      if (sources.length !== 1) {
        throw new Error(
          `Ожидалось одно правило корреляции в ${directory}, найдено ${sources.length}`
        );
      }
      pending.push({ source: sources[0], contextPackage: sources[0].packagePath });
    }
    if (additionalCode !== undefined) {
      pending.push({
        source: {
          file: '<enrichment>',
          directory: '',
          name: '<enrichment>',
          tokens: tokenize(additionalCode),
          packagePath
        },
        contextPackage: packagePath,
        macro: true
      });
    }
    while (pending.length > 0) {
      this.checkCancellation();
      const frame = pending.pop();
      const { source, contextPackage, macro, negated, uncertain } = frame;
      const key = `${canonicalSourcePath(source.file)}|${macro ? source.name.toLowerCase() + '|' + canonicalSourcePath(contextPackage) + '|' + !!negated + '|' + !!uncertain : ''}`;
      if (frame.exit) {
        labels.pop();
        active.delete(key);
        completed.add(key);
        continue;
      }
      if (active.has(key)) {
        throw new Error(`Циклическая зависимость: ${[...labels, source.name].join(' -> ')}`);
      }
      if (completed.has(key)) {
        continue;
      }
      active.add(key);
      labels.push(source.name);
      if (!macro) {
        rulePaths.push(source.directory);
      }
      const references = source.references || (source.references = source.cachedRule
        ? (source.cachedRule.references ||= parseReferences(tokenize(source.cachedRule.code)))
        : parseReferences(source.tokens));
      const unboundedScopes=references.inputScopes?.some(scope=>!boundedInput(scope,contextPackage))??false;
      if (references.unknown || ((negated || uncertain) && references.producerPredicate) ||
          unboundedScopes && references.producerPredicate) {
        fallbackReasons.add(
          `Неизвестный/динамический предикат correlation_name: ${source.file} (${source.name})`
        );
      }
      const targets: Frame[] = [];
      for (const [name, excluded] of [
        ...references.macros.map((name) => [name, !!negated] as const),
        ...references.negatedMacros.map((name) => [name, true] as const)
      ]) {
        const target = this.choose(this.macros, name, contextPackage, true);
        if (target) {
          targets.push({ source: target, contextPackage, macro: true, negated: excluded,
            // Macro-only producer references must not bypass an unbounded
            // neighboring event scope. Truly producer-free macro chains do not
            // need all-package compilation merely because a caller contains OR.
            uncertain: !!uncertain || unboundedScopes || references.uncertainMacros.some(value=>value.toLowerCase()===name.toLowerCase()) });
        } else {
          fallbackReasons.add(`Макрос filter::${name} не найден: ${source.file}`);
        }
      }
      for (const name of negated ? [] : references.names) {
        const target = this.choose(this.rules, name, contextPackage);
        if (!target) {
          throw new Error(`Не удалось найти вспомогательное правило ${name} (из ${source.file})`);
        }
        targets.push({ source: target, contextPackage: target.packagePath });
      }
      pending.push({ ...frame, exit: true }, ...targets.reverse());
    }
    return { rulePaths: [...new Set(rulePaths)], fallbackReasons: [...fallbackReasons].sort() };
  }

  public resolveNames(
    names: string[],
    packagePath: string,
    additionalCode?: string
  ): CorrelationDependencyResult {
    const directories = names.map((name) => {
      const source = this.choose(this.rules, name, packagePath);
      if (!source) {
        throw new Error(`Не удалось найти зависимое правило ${name}`);
      }
      return source.directory;
    });
    return this.resolve(directories, packagePath, additionalCode);
  }
}
