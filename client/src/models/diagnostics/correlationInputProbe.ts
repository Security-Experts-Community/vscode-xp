import { subprocessExitCodes } from '../siemj/subprocessExitCodes';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type * as vscode from 'vscode';
import type { Configuration } from '../configuration';
import type { IndexedTestCase } from './repositoryIndex';
import type { TestInputProbeResult } from './testInputMembership';
import { TestScenario } from '../../helpers/testScenario';
import { declaredRuleName } from '../../helpers/affectedTestsIndex';
import { canonicalSourcePath } from '../siemj/integrationBuildPlan';
import { readPipelineReport } from '../../views/correlationGraph/pipelineResult';

export interface CorrelationInputProbeProgress {
  phase: 'dependencies' | 'build' | 'inputs';
  message: string;
  completed?: number;
  total?: number;
}

/** Keep initial table state, never execute a consumer's event/table assertions. */
export function correlationProbeScenario(source: string): string {
  const scenario = new TestScenario(source);
  let offset = 0;
  let outside = '';
  let sawExpectation = false;
  for (const directive of scenario.directives) {
    outside += source.slice(offset,directive.start);
    offset = directive.end;
    if (directive.kind === 'expectation') sawExpectation = true;
    else {
      if (sawExpectation) throw new Error('Interleaved table changes require the original consumer test; input discovery is incomplete.');
      const text = source.slice(directive.start,directive.end);
      if (!/^\s*table_list\b/.test(text)) throw new Error('Only raw input and initial table_list data are supported by correlation input discovery.');
      if (directive.jsonStart === undefined && !/^\s*table_list\s+default\s*(?:#.*)?$/.test(text))
        throw new Error('Unsupported table_list directive in correlation input discovery.');
    }
  }
  outside += source.slice(offset);
  if (outside.replace(/#[^\r\n]*|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,'').trim())
    throw new Error('Unsupported test instructions cannot be safely removed during input discovery.');
  const input = scenario.getInput().trim();
  return (input ? input+'\n\n' : '')+'expect any {}\n';
}

/** Assertions do not participate in the cache identity; raw bytes/table state do. */
export function correlationProbeKey(raw: string, scenario: string): string {
  return crypto.createHash('sha256').update(JSON.stringify([raw,scenario])).digest('hex');
}

/** An empty correlation stream can be complete; an absent/malformed trace cannot. */
export function correlationProbeEvidence(report: string): TestInputProbeResult {
  try {
    const parsed = readPipelineReport(report);
    const markers = [...report.matchAll(/^[^\S\r\n]*\[From(Normalizer|Enricher|Correlator)\][^\S\r\n]*/gm)];
    const observed = parsed.stages.reduce((count,stage)=>count+stage.events.length,0)+parsed.notNormalized.length;
    const complete = !!parsed.trace && markers.some(marker=>marker[1]==='Normalizer') && markers.length===observed;
    return {
      events: parsed.stages.find(stage=>stage.stage==='correlation').events.map(event=>JSON.parse(event)),
      complete, ...(complete ? {} : {message:'SDK upstream trace is missing or incomplete.'})
    };
  } catch (error) { return {events:[],complete:false,message:error.message}; }
}

/**
 * Run only the selected upstream correlation graph against candidate inputs.
 * Consumer assertions are never run until the caller has established membership.
 */
export async function probeCorrelationInputs(
  config: Configuration,
  root: string,
  producerPaths: string[],
  tests: IndexedTestCase[],
  token?: vscode.CancellationToken,
  progress?: (value: CorrelationInputProbeProgress) => void
): Promise<Map<string,TestInputProbeResult>> {
  const result = new Map<string,TestInputProbeResult>();
  const unique = [...new Map(tests.map(test=>[canonicalSourcePath(test.testPath),test])).values()];
  const unknown = (message: string) => {
    for (const test of unique) result.set(canonicalSourcePath(test.testPath),{events:[],complete:false,message});
    return result;
  };
  if (!unique.length) return result;
  if (token?.isCancellationRequested) return unknown('Correlation input discovery cancelled.');
  if (!producerPaths.length) return unknown('No upstream correlation was selected.');
  const integrations = unique.filter(test=>test.kind==='integration');
  for (const test of unique.filter(test=>test.kind!=='integration'))
    result.set(canonicalSourcePath(test.testPath),{events:[],complete:false,message:'This discovery stage accepts integration inputs only.'});
  if (!integrations.length) return result;

  // Lazy imports keep the scenario/evidence contract usable without a VS Code host.
  const [{createDiagnosticConfiguration,diagnosticOutputDirectory,isWithinDirectory},{Correlation},{SiemjManager,GetSIEMJVersion,SIEMJVersion},
    {IntegrationTestRunner,IntegrationTestRunnerOptions,CompilationType},{RunIntegrationTestDialog},
    {RuntimeQueue},{RegExpHelper},{BuildArtifactsCache},{preparePipelineInput}] = await Promise.all([
      import('./diagnosticsConfiguration'), import('../content/correlation'), import('../siemj/siemjManager'),
      import('../tests/integrationTestRunner'), import('../../views/runIntegrationDialog'),
      import('../siemj/runtimeQueue'), import('../../helpers/regExpHelper'), import('../siemj/buildArtifactsCache'),
      import('../../views/correlationGraph/pipelineInput')
    ]);
  const directory = diagnosticOutputDirectory(config,root,'correlation-input-probes',
    crypto.createHash('sha256').update(canonicalSourcePath(root)).digest('hex').slice(0,16));
  const scoped = createDiagnosticConfiguration(config,root,directory,token);
  if (GetSIEMJVersion(scoped)!==SIEMJVersion.Second) return unknown('Upstream input discovery requires SDK 2; no consumer tests were run.');
  return RuntimeQueue.run(scoped.getBaseOutputDirectoryPath(),async()=>{
    let scratch: string;
    let runner: InstanceType<typeof IntegrationTestRunner>;
    let builder: ReturnType<InstanceType<typeof SiemjManager>['getConfigBuilder']>;
    const cancel = () => { if (token?.isCancellationRequested) throw new Error('Correlation input discovery cancelled.'); };
    try {
      cancel();
      const contentRoot = path.join(root,'packages');
      const fingerprint = await BuildArtifactsCache.sourceFingerprint(scoped,contentRoot,[contentRoot],token);
      const observed = new Map<string,string>();
      const manager = new SiemjManager(scoped,token);
      const dialog = new RunIntegrationTestDialog(scoped,{cancellationToken:token});
      const options = new IntegrationTestRunnerOptions();
      options.cancellationToken = token;
      options.onProgress = message=>progress?.({phase:'build',message});
      const producers = [...new Set(producerPaths.map(file=>path.resolve(file)))];
      for (const [index,file] of producers.entries()) {
        cancel();
        progress?.({phase:'dependencies',message:path.relative(root,file),completed:index,total:producers.length});
        if (!isWithinDirectory(contentRoot,file) || !/\.co$/i.test(file) ||
          canonicalSourcePath(await fs.promises.realpath(file))!==canonicalSourcePath(file))
          throw new Error('Selected upstream correlation is outside production content or traverses a link.');
        const source = await fs.promises.readFile(file,'utf8');
        observed.set(file,source);
        const owner = path.dirname(file);
        const rule = new Correlation(declaredRuleName(source)||path.basename(owner),path.dirname(owner));
        rule.setFileName(path.basename(file));
        rule.getDirectoryPath=()=>owner;rule.getFilePath=()=>file;rule.getRuleFilePath=()=>file;
        await rule.setRuleCode(source,false);
        const current = await dialog.getIntegrationTestRunOptionsForSingleRule(rule);
        if (current.correlationCompilation===CompilationType.AllPackages || current.dependencyFallbackReasons.length)
          throw new Error('Upstream dependencies are not exact; no consumer graph was run: '+current.dependencyFallbackReasons.join('; '));
        current.correlationCompilation=CompilationType.Auto;
        current.dependentCorrelations=[...new Set([owner,...current.dependentCorrelations])];
        current.correlationPackagePaths=[];current.currPackagePath=undefined;
        options.union(current);
      }
      cancel();
      scratch = await fs.promises.mkdtemp(path.join(directory,'probe-'));
      const input = path.join(scratch,'stream');
      const testDirectory = path.join(input,'tests');
      const runtime = path.join(scratch,'runtime');
      await fs.promises.mkdir(testDirectory,{recursive:true});
      await fs.promises.writeFile(path.join(input,'rule.co'),'# Upstream input discovery only\nrule Upstream_Input_Probe: Empty\n');
      const payloads = new Map<string,{number:number;tests:IndexedTestCase[]}>();
      for (const [index,test] of integrations.entries()) {
        cancel();
        progress?.({phase:'inputs',message:path.relative(root,test.testPath),completed:index,total:integrations.length});
        try {
          if (!test.rawPath || !isWithinDirectory(root,test.rawPath) || !isWithinDirectory(root,test.testPath))
            throw new Error('Candidate input lies outside the selected repository.');
          const [raw,source] = await Promise.all([fs.promises.readFile(test.rawPath,'utf8'),fs.promises.readFile(test.testPath,'utf8')]);
          observed.set(test.rawPath,raw);observed.set(test.testPath,source);
          const scenario = correlationProbeScenario(source);
          const hash = correlationProbeKey(raw,scenario);
          const existing = payloads.get(hash);
          if (existing) { existing.tests.push(test); continue; }
          const preparedRaw = preparePipelineInput(raw).content;
          const number = payloads.size+1;
          payloads.set(hash,{number,tests:[test]});
          await Promise.all([
            fs.promises.writeFile(path.join(testDirectory,`test_conds_${number}.tc`),scenario),
            fs.promises.writeFile(path.join(testDirectory,`raw_events_${number}.json`),preparedRaw)
          ]);
        } catch (error) { result.set(canonicalSourcePath(test.testPath),{events:[],complete:false,message:error.message}); }
      }
      if (!payloads.size) return result;
      cancel();
      // Unsupported candidate inputs stay unknown; they must not pay for an unused graph.
      progress?.({phase:'build',message:'Preparing upstream correlation graph…'});
      runner = new IntegrationTestRunner(scoped,manager.getConfigBuilder(contentRoot));
      const compiled = await runner.compileArtifacts(options);
      if (compiled.buildSucceeded!==true) throw new Error(compiled.statusMessage||'Upstream graph preparation failed.');
      cancel();
      progress?.({phase:'inputs',message:'Checking upstream events (no consumer assertions)…',completed:0,total:payloads.size});
      builder = manager.getConfigBuilder(contentRoot);
      builder.addTestsRun(input, { tmpFilesPath: runtime, reportsDirectoryIsOwned: true,
        includeCorrelation: true, artifactsDirectory: runner.preparedArtifactsDirectory });
      const pipelineConfigPath = path.join(builder.outputFolder, scoped.getTestPipelineConfigName());
      const pipelineConfig = JSON.parse(await fs.promises.readFile(pipelineConfigPath,'utf8'));
      pipelineConfig.fields={'exclude-non-taxonomy-fields':false,exclude:['body'],
        include:['_dropped','_applied_enrichment_rules'],'filter-expect-events':[]};
      await fs.promises.writeFile(pipelineConfigPath,JSON.stringify(pipelineConfig,null,2));
      const channel = scoped.getOutputChannel();
      if (channel) {
        let pending = '';
        const observe = (text: string) => {
          const lines=(pending+text).split(/\r?\n/);pending=lines.pop().slice(-65536);
          for (const line of lines) {
            const match=/^(?:TEST_PIPELINE :: )?\[[^\]\r\n]+\]\s*<(\d+)\/\d+> Test end\s*$/.exec(line);
            if (match) try { progress?.({phase:'inputs',message:'SDK upstream inputs checked',completed:Number(match[1]),total:payloads.size}); }
            catch { /* Advisory progress must not break a child-process stream. */ }
          }
        };
        const live = new Proxy(channel,{get(target,property){
          if (property==='append') return (text: string)=>{observe(text);target.append(text);};
          if (property==='appendLine') return (text: string)=>{observe(text+'\n');target.appendLine(text);};
          const value=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
        }});
        scoped.getOutputChannel=()=>live;
      }
      const execution = await manager.executeSiemjConfig(builder);
      cancel();
      if (execution.isInterrupted) throw new Error('Upstream SDK probe was interrupted.');
      const parsed = execution.parsed;
      const codes = subprocessExitCodes(execution.output);
      const errors=parsed.fileDiagnostics.some(file=>file.diagnostics.some(diagnostic=>diagnostic.severity===0));
      // `expect any` may fail when upstream emits nothing. Its synthetic assertion
      // failure is not a failure of input discovery; backend/build failures are.
      if (errors || !(execution.exitCode === 0 && codes.every(code => code === 0) ||
          execution.exitCode === 1 && parsed.failedTestNumbers.length > 0 && codes.every(code => code === 0 || code === 1)))
        throw new Error(parsed.statusMessage||'Upstream SDK execution failed.');
      const reports = RegExpHelper.getEnrichedCorrTestEventsFileNameNew(execution.output);
      let completed = 0;
      for (const payload of payloads.values()) {
        cancel();
        const report = reports.get(String(payload.number))?.detailedReportFilePath?.trim();
        const evidence = report ? correlationProbeEvidence(await fs.promises.readFile(report,'utf8')) :
          {events:[],complete:false,message:'SDK did not return this upstream input trace.'};
        for (const test of payload.tests) result.set(canonicalSourcePath(test.testPath),evidence);
        progress?.({phase:'inputs',message:`Reading upstream trace ${++completed}/${payloads.size}`,
          completed:payloads.size,total:payloads.size});
      }
      for (const [file,source] of observed) {
        cancel();
        if (await fs.promises.readFile(file,'utf8')!==source) throw new Error('Input/source changed during upstream discovery: '+file);
      }
      if (fingerprint!==await BuildArtifactsCache.sourceFingerprint(scoped,contentRoot,[contentRoot],token))
        throw new Error('Production sources changed during upstream discovery; run the check again.');
      return result;
    } catch (error) { return unknown(error.message); }
    finally {
      await builder?.dispose();
      await runner?.dispose();
      if (scratch) await fs.promises.rm(scratch, { recursive: true, force: true });
    }
  });
}
