import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { Configuration } from '../configuration';
import { Normalization } from '../content/normalization';
import { EmptyNormalizationInputException, SiemjManager } from '../siemj/siemjManager';
import { createDiagnosticConfiguration, diagnosticOutputDirectory } from './diagnosticsConfiguration';
import { withDiscoveryInputFile } from './discoveryInputScratch';
import { affectedRepositoryTestsAsync, IndexedTestCase, IndexedTestKind, RepositoryInventory } from './repositoryIndex';
import { runSavedTestResults } from '../tests/testResultsRunner';
import { TestResultsStore, TestResultRecord } from '../tests/testResultsStore';
import { evaluateTestInputMembership } from './testInputMembership';
import { probeCorrelationInputs } from './correlationInputProbe';
import { readGitHeadSource } from './gitChanges';
import { ChangedContentItem } from './changedContent';
import { extractJsonObjects } from '../../helpers/siemj2EventsParser';
import { diagnosticFileHash } from './diagnosticFileHash';
import { inspectRepositoryObjectIds, inspectRepositoryStructure, RepositoryFinding } from './staticDiagnostics';
import { PerformanceTrace } from '../../helpers/performanceTrace';
import { prepareNormalizationRpcBatch, NormalizationRpcBatchLimitError, NormalizationRpcEvidence } from './normalizationRpcBatch';
import { OperationCanceledException } from '../operationCanceledException';
import { hasEquivalentNormalizationDependencies } from '../../helpers/normalizationDependencyEquivalence';
import { runWithConcurrency } from '../../helpers/runWithConcurrency';
import { TaxonomyHelper } from '../../helpers/taxonomyHelper';
import { contentCheckPathKey as key } from './contentCheckPathKey';

export interface ChangeRunProgress { phase: string; message: string; completed?: number; total?: number; }
export interface ContentChangeRunResult {
  records: TestResultRecord[];
  matchedSources: Record<string, string[]>;
  skipped: number;
  unknown: number;
  cancelled: boolean;
  warnings: string[];
  checkedContent: number;
  findings: RepositoryFinding[];
  structureCompleted?: boolean;
  structureTaxonomyAvailable?: boolean;
  structureRequested?: boolean;
  testsRequested?: boolean;
  testCounts?: Partial<Record<IndexedTestKind,number>>;
}
export interface ChangeTestRunOptions {checkStructure?:boolean;testKinds?:IndexedTestKind[];
  /** Immutable MR merge-base reader; avoids reading HEAD of an unrelated checkout. */
  readPreviousSource?:(currentPath:string,previousPath?:string)=>Promise<string|undefined>;
}

/** Content checks stay separate from SDK test results and never require event localization for non-event content. */
export async function inspectOwnChangedContent(inventory: RepositoryInventory, items: ChangedContentItem[],
  token: vscode.CancellationToken, progress: (value: ChangeRunProgress) => void, taxonomy?:Record<string,unknown>): Promise<{
    checkedContent: number; findings: RepositoryFinding[]; completed: boolean;
  }> {
  const findings: RepositoryFinding[] = [];
  const metadata = new Set(items.map(item => key(path.join(path.dirname(item.sourcePath), 'metainfo.yaml'))));
  progress({phase:'structure',message:'Checking metadata identities…'});
  // Identity collisions may be elsewhere in the repository; report only the selected definition.
  const objectIds = await inspectRepositoryObjectIds(inventory.files, () => token.isCancellationRequested);
  findings.push(...objectIds.findings.filter(finding => metadata.has(key(finding.path))));
  let checkedContent = 0;
  for (const item of items) {
    if (token.isCancellationRequested) break;
    progress({phase:'structure',message:path.relative(inventory.root,item.sourcePath),completed:checkedContent,total:items.length});
    const owner = key(path.dirname(item.sourcePath));
    const ownFiles = inventory.files.filter(file => {
      const directory = path.dirname(file.path), name = path.basename(directory).toLowerCase();
      return key(directory) === owner && path.basename(file.path).toLowerCase() === 'metainfo.yaml' ||
        ['tests','i18n'].includes(name) && key(path.dirname(directory)) === owner;
    });
    // The existing localization scanner assumes event descriptions; .tl/.en/.agr/.flt do not share that contract.
    const eventRules = ['normalization','correlation'].includes(item.kind) ? [item.sourcePath] : [];
    findings.push(...await inspectRepositoryStructure(eventRules, ownFiles, () => token.isCancellationRequested, taxonomy));
    if (!token.isCancellationRequested) checkedContent++;
  }
  progress({phase:'structure',message:'Content structure checked',completed:checkedContent,total:items.length});
  return {checkedContent,findings,completed:objectIds.completed && !token.isCancellationRequested};
}

/** Relations discover candidates; only input-stage SDK evidence admits a dependent case. */
export async function runContentChangeTests(config: Configuration, inventory: RepositoryInventory,
  items: ChangedContentItem[], mode: 'own' | 'using', stage: 'all' | 'integration',
  token: vscode.CancellationToken, progress: (value: ChangeRunProgress) => void,
  options:ChangeTestRunOptions={},headRevision?:string): Promise<ContentChangeRunResult> {
  const selected = new Set(items.map(item => key(item.sourcePath)));
  const result: ContentChangeRunResult = { records: [], matchedSources: {}, skipped: 0, unknown: 0, cancelled: false, warnings: [], checkedContent:0, findings:[] };
  let tests: IndexedTestCase[];
  let assertAdmissionCurrent:(()=>Promise<void>)|undefined;
  const kinds=new Set(options.testKinds??(stage==='integration'?['integration']:['normalization','correlation-unit','integration']));
  result.structureRequested=options.checkStructure??(mode==='own');result.testsRequested=kinds.size>0;
  if(result.structureRequested) {
    const eventContent=items.some(item=>item.kind==='normalization'||item.kind==='correlation');
    const loadedTaxonomy=eventContent?await TaxonomyHelper.getTaxonomySignaturesPlain(config).catch(()=>undefined):undefined;
    const taxonomy=loadedTaxonomy&&typeof loadedTaxonomy==='object'&&!Array.isArray(loadedTaxonomy)?loadedTaxonomy:undefined;
    if(eventContent)result.structureTaxonomyAvailable=!!taxonomy;
    const structure = await inspectOwnChangedContent(inventory,items,token,progress,taxonomy);
    result.checkedContent = structure.checkedContent; result.findings = structure.findings; result.structureCompleted = structure.completed;
  }
  if(!result.testsRequested||token.isCancellationRequested){
    result.cancelled=token.isCancellationRequested;
    progress({phase:'done',message:'Completed',completed:result.checkedContent,total:items.length});return result;
  }
  const store = TestResultsStore.get(config);
  if (mode === 'own') {
    tests = inventory.tests.filter(test => selected.has(key(test.rulePath)));
  }
  else {
    progress({phase:'discovery',message:'Resolving candidate inputs…'});
    const previous = new Map<string,string>();
    const currentSources = new Map(inventory.files.map(file => [key(file.path), file.code]));
    for (const [index,item] of items.entries()) {
      if(token.isCancellationRequested){result.cancelled=true;return result;}
      progress({phase:'discovery',message:path.relative(inventory.root,item.sourcePath),completed:index,total:items.length});
      const source = options.readPreviousSource?await options.readPreviousSource(item.sourcePath,item.previousPath):
        await readGitHeadSource(inventory.root, item.previousPath || item.sourcePath,headRevision).catch(()=>undefined);
      // Git stores LF while Windows worktrees may use CRLF. Only dependency
      // discovery shares this equivalent graph; the freshness bindings below
      // still fingerprint exact source/input bytes without normalization.
      if (source && source.replace(/\r\n/g,'\n') !== currentSources.get(key(item.sourcePath))?.replace(/\r\n/g,'\n'))
        previous.set(item.sourcePath, source);
    }
    const affected = await PerformanceTrace.measure('analysis.affected.candidates.current', () =>
      affectedRepositoryTestsAsync(inventory, items.map(item => item.sourcePath), token, false),
      {files:inventory.files.length, sources:items.length});
    result.warnings.push(...affected.warnings);
    const oldInventory = {...inventory, files:inventory.files.map(file=>{
      const source=previous.get(file.path);return source===undefined?file:{...file,code:source};
    })};
    // Share only the static graph when both real parser projections are equal.
    // Keep previous source bytes below for SDK identity aliases and freshness.
    const needsHeadGraph = [...previous].some(([file,code]) => {
      const current=inventory.files.find(value=>key(value.path)===key(file));
      return !current || !hasEquivalentNormalizationDependencies(inventory.root,{...current,code},current);
    });
    const beforeReport = needsHeadGraph ? await PerformanceTrace.measure('analysis.affected.candidates.head', () =>
      affectedRepositoryTestsAsync(oldInventory,items.map(item=>item.sourcePath),token,false),
      {changedSources:previous.size}) : undefined;
    tests = [...new Map([...affected.tests,...(beforeReport?.tests??[])].map(test=>[key(test.testPath),test])).values()]
      .filter(test=>!selected.has(key(test.rulePath)));
    tests = tests.filter(test => kinds.has(test.kind));
    const dependencyItems=items.filter(item=>!['normalization','correlation'].includes(item.kind));
    const eventItems=items.filter(item=>['normalization','correlation'].includes(item.kind));
    const dependencies=new Map(dependencyItems.map(item=>[key(item.sourcePath),item.sourcePath]));
    const eventSources=new Set(eventItems.map(item=>key(item.sourcePath)));
    const candidatePaths=new Set(tests.map(test=>key(test.testPath)));
    const dependencySources=new Map<string,string[]>();
    const eventPaths=new Set<string>();
    // Each report already contains one chain rooted at the selected producer
    // for every admitted candidate. Reuse that provenance; rebuilding the whole
    // Relations/lexical index per producer only recovered these same entries.
    if(dependencyItems.length)for(const report of [affected,beforeReport].filter(Boolean))for(const entry of report.entries){
      if(!entry.chain.length)continue;
      const producer=key(entry.chain[0]),dependency=dependencies.get(producer);
      for(const file of entry.testPaths){
        const testPath=key(file);if(!candidatePaths.has(testPath))continue;
        if(eventSources.has(producer))eventPaths.add(testPath);
        if(dependency){
          const sources=dependencySources.get(testPath)||[];
          if(!sources.includes(dependency))sources.push(dependency);
          dependencySources.set(testPath,sources);
        }
      }
    }
    const dependencyTests=tests.filter(test=>dependencySources.has(key(test.testPath)));
    store.beginRun();
    progress({phase:'inputs',message:'Checking saved input snapshot…',completed:0,total:tests.length});
    const discoveryBinding=await PerformanceTrace.measure('analysis.affected.inputs.snapshot', () =>
      store.capture(inventory.root,[...items.map(item=>item.sourcePath),
        ...tests.flatMap(test=>[test.testPath,test.rawPath].filter(Boolean))],token), {candidates:tests.length});
    if(token.isCancellationRequested){result.cancelled=true;return result;}
    for(const file of inventory.files){
      const captured=discoveryBinding.files[path.resolve(file.path)];
      if(file.hash&&captured&&file.hash!==captured)throw new Error('Input/source changed while indexing; run the check again: '+file.path);
    }
    if(dependencyItems.length){
      // Static admission consumes production sources/metadata, not only the
      // chosen producer. Bind the graph used to select dependency candidates
      // before an SDK capture can bless newer bytes under the same Git status.
      const production=inventory.files.filter(file=>file.hash&&(/\.(xp|co|en|agr|flt|tl)$/i.test(file.path)||/[/\\]metainfo\.yaml$/i.test(file.path)));
      await runWithConcurrency(production,16,async file=>{
        if(file.hash!==await diagnosticFileHash(file.path,token))throw new Error('Dependency source changed while indexing; refresh the list: '+file.path);
      });
    }
    assertAdmissionCurrent=async()=>{
      if(discoveryBinding.sourceFingerprint!==await store.currentSource(inventory.root))throw new Error('Sources changed during input discovery; run the check again.');
      for(const [file,hash]of Object.entries(discoveryBinding.files))
        if(hash!==await diagnosticFileHash(file,token))throw new Error('Input changed during discovery; run the check again: '+file);
    };
    if(eventItems.length){
    if(dependencyItems.length){
      tests=tests.filter(test=>eventPaths.has(key(test.testPath)));
    }
    const output = diagnosticOutputDirectory(config, inventory.root, 'change-tests',
      crypto.createHash('sha256').update(key(inventory.root)).digest('hex').slice(0,16));
    const nf = items.find(item => item.kind === 'normalization');
    let normalizer: SiemjManager, anchor: Normalization, normalizationConfig: Configuration;
    const normalizations = new Map<string, Promise<Record<string,unknown>[]>>();
    // One immutable read per raw path within this admission. The independent
    // final source/input hash fence below still reads current disk metadata/bytes.
    const rawInputs = new Map<string,{raw:string;hash:string}>();
    const readRaw = async (file:string) => {
      const existing=rawInputs.get(key(file));if(existing)return existing;
      const raw=await fs.promises.readFile(file,'utf8');
      const value={raw,hash:crypto.createHash('sha256').update(raw).digest('hex')};
      rawInputs.set(key(file),value);return value;
    };
    let batchedNormalizations: Map<string, NormalizationRpcEvidence>;
    if (nf && tests.some(test=>test.kind==='integration')) {
      const scoped = createDiagnosticConfiguration(config,inventory.root,path.join(output,'discovery'),token);
      normalizationConfig = scoped;
      normalizer = new SiemjManager(scoped,token);
      const directory=path.dirname(nf.sourcePath);
      anchor=Normalization.create(path.basename(directory),path.dirname(directory),path.basename(nf.sourcePath));
      anchor.getDirectoryPath=()=>directory;anchor.getFilePath=()=>nf.sourcePath;anchor.getRuleFilePath=()=>nf.sourcePath;
      await anchor.setRuleCode(inventory.files.find(file=>key(file.path)===key(nf.sourcePath))?.code||'',false);
    }
    // Prove upstream membership before running any consumer assertion.
    const upstream = await probeCorrelationInputs(config, inventory.root,
      items.filter(item=>item.kind==='correlation').map(item=>item.sourcePath),
      items.some(item=>item.kind==='correlation') ? tests.filter(test=>test.kind==='integration') : [], token,
      value=>progress({...value,phase:'provenance'}));
    const evaluateMembership = (normalizeOne?: (input: string) => Promise<string>) => evaluateTestInputMembership({ inventory, selectedPaths:eventItems.map(item=>item.sourcePath),tests,
      previousSources:previous,token,
      normalize: normalizeOne ? async(test)=> {
        const {raw,hash} = await readRaw(test.rawPath);
        const batched = batchedNormalizations?.get(hash);
        if (batched && !batched.error) {
          return {events:batched.events,complete:batched.complete,
            message:batched.complete ? undefined : 'SDK did not completely normalize this input; membership is unknown.'};
        }
        if (!normalizations.has(hash)) normalizations.set(hash,withDiscoveryInputFile(output,raw,async(input)=>{
          const text=await normalizeOne(input);
          return extractJsonObjects(text).map(event=>JSON.parse(event));
        }));
        const events = await normalizations.get(hash);
        const complete = events.length > 0 && events.every(event => event.normalized !== false);
        return {events,complete,message:complete ? undefined : 'SDK did not completely normalize this input; membership is unknown.'};
      } : undefined,
      probePipeline: async(test)=> {
        return upstream.get(key(test.testPath)) || {events:[],complete:false,message:'No SDK upstream trace available'};
      },
      onProgress: value=>progress({phase:'inputs',message:value.test ? path.relative(inventory.root,value.test.testPath) : 'Checking test inputs…',
        completed:value.completed,total:value.total}) });
    const evaluatePrepared = async (normalizeOne: (input:string)=>Promise<string>, prepareGraph?:()=>Promise<string>) => {
      // A finite RPC stream loads the full NF graph once for many inputs, while
      // reset/ack boundaries preserve each raw file's independent evidence.
      // Keep SDK 1/Docker and oversized/opaque inputs on the established path.
      // Graph-only preparation makes even one healthy RPC input worthwhile.
      if (normalizationConfig.getCurrentSIEMJVersion?.() === '2' && !normalizationConfig.shouldUseDockerToolRunner?.() &&
          tests.filter(test=>test.kind==='integration').length >= (prepareGraph?1:4)) {
        const inputs = new Map<string,string>();
        for (const test of tests.filter(test=>test.kind==='integration')) {
          if (token.isCancellationRequested) throw new OperationCanceledException('Input discovery cancelled');
          try {
            const {raw,hash}=await readRaw(test.rawPath);
            inputs.set(hash,raw);
          } catch(error) { if(token.isCancellationRequested)throw error; /* Per-case reader reports this input error. */ }
        }
        if (inputs.size >= (prepareGraph?1:4)) {
          let firstEntry:[string,string];
          let batch:ReturnType<typeof prepareNormalizationRpcBatch>;
          try {
            // Validate before sharing a wire: malformed data must not hang the
            // CLI's JSON reader or prevent later healthy inputs being checked.
            if(!prepareGraph) for(const entry of inputs)
              if(prepareNormalizationRpcBatch([{key:entry[0],raw:entry[1]}]).requestCount){firstEntry=entry;break;}
            batch=prepareNormalizationRpcBatch([...inputs].filter(([key])=>key!==firstEntry?.[0]).map(([key,raw])=>({key,raw})));
          }
          catch(error) { if(!(error instanceof NormalizationRpcBatchLimitError))throw error; }
          if(batch){
            // Native sessions can prepare the full graph without first loading
            // it into a throwaway NORMALIZE child. Older callers keep the first
            // established input path and reuse that input's result.
            let preparedGraph:string;
            if(prepareGraph && batch.requestCount) preparedGraph=await prepareGraph();
            let emptyFirst:NormalizationRpcEvidence;
            if(firstEntry){
              const [firstHash,firstRaw]=firstEntry;
              const first=withDiscoveryInputFile(output,firstRaw,async input=>
                extractJsonObjects(await normalizeOne(input)).map(event=>JSON.parse(event)));
              normalizations.set(firstHash,first);
              try {await first;}
              catch(error){
                if(!(error instanceof EmptyNormalizationInputException))throw error;
                emptyFirst={events:[],eventJson:[],complete:false};
              }
            }
            if(token.isCancellationRequested)throw new OperationCanceledException('Input discovery cancelled');
            if(batch.requestCount){
              progress({phase:'inputs',message:'Checking test inputs…',completed:firstEntry?1:0,total:inputs.size});
              const graph=preparedGraph||normalizationConfig.getNormalizationsGraphFilePath(path.basename(anchor.getContentRootPath(normalizationConfig)));
              const execution=await PerformanceTrace.measure('analysis.affected.inputs.rpc',()=>normalizationConfig.getToolRunner().runTool(
                normalizationConfig.getNormalizerCli(),[graph,'--json-rpc'],{stdinText:batch.stdin,encoding:'utf-8',
                  maxOutputBytes:32*1024*1024,cwd:output,cancellationToken:token}),{inputs:inputs.size-(firstEntry?1:0),requests:batch.requestCount});
              if(execution.isInterrupted||token.isCancellationRequested)throw new OperationCanceledException('Input discovery cancelled');
              if(execution.exitCode!==0)throw new Error('Normalization input discovery failed (exit code '+execution.exitCode+').');
              try {batchedNormalizations=batch.parse(execution.output);}
              catch(error){if(!(error instanceof NormalizationRpcBatchLimitError))throw error;}
            }else batchedNormalizations=batch.parse('');
            if(emptyFirst)(batchedNormalizations??=new Map()).set(firstEntry[0],emptyFirst);
          }
        }
      }
      return evaluateMembership(normalizeOne);
    };
    const membership = await PerformanceTrace.measure('analysis.affected.inputs.admission', () => normalizer
      ? normalizer.withPreparedNormalization(anchor, evaluatePrepared)
      : evaluateMembership(), {candidates:tests.length});
    result.skipped = membership.cases.filter(value=>value.status==='skipped').length;
    result.warnings.push(...membership.warnings);
    result.unknown = membership.cases.filter(value=>value.status==='unknown'||value.status==='error').length;
    result.warnings.push(...membership.cases.filter(value=>value.status==='error'||value.status==='unknown')
      .slice(0,20).map(value=>path.relative(inventory.root,value.test.testPath)+': '+value.message));
    for (const value of membership.cases.filter(value=>value.status==='matched')) result.matchedSources[key(value.test.testPath)] = value.producerPaths;
    tests = membership.matchedTests;
    if(!token.isCancellationRequested){
      progress({phase:'inputs',message:'Checking saved input snapshot…'});
      await assertAdmissionCurrent();
    }
    }else tests=[];
    tests=[...new Map([...tests,...dependencyTests].map(test=>[key(test.testPath),test])).values()];
    for(const [test,sources]of dependencySources)result.matchedSources[test]=[...new Set([...(result.matchedSources[test]||[]),...sources])];
  }
  tests = tests.filter(test => kinds.has(test.kind));
  if (token.isCancellationRequested) { result.cancelled=true; return result; }
  result.testCounts={};
  for(const kind of kinds)result.testCounts[kind]=0;
  for(const test of tests)result.testCounts[test.kind]++;
  progress({phase:'tests',message:'Running selected tests…',completed:0,total:tests.length});
  if(tests.length) {
    try { await PerformanceTrace.measure('analysis.tests.replay', () => runSavedTestResults(config,inventory.root,tests,{token,exactTestSelection:true,source:'diagnostics',
      onProgress:message=>progress({phase:'tests',message})}), {cases:tests.length}); }
    catch(error) {
      if(error instanceof OperationCanceledException||error instanceof vscode.CancellationError)result.cancelled=true;
      else result.warnings.push(error.message);
    }
  }
  if(assertAdmissionCurrent&&!token.isCancellationRequested){
    try{await assertAdmissionCurrent();}
    catch(error){throw new Error([...result.warnings,error.message].join('\n'));}
  }
  const paths = new Set(tests.map(test=>key(test.testPath)));
  result.records = store.list(inventory.root).filter(record=>paths.has(key(record.test.testPath)));
  // Keep cancellation visible; never turn an unfinished input discovery into PASS.
  result.cancelled=result.cancelled||token.isCancellationRequested;
  progress({phase:'done',message:'Completed',completed:result.records.length,total:tests.length});
  return result;
}
