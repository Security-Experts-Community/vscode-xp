import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { TestHelper } from '../../helpers/testHelper';
import { TestScenario } from '../../helpers/testScenario';
import { SaveAllCommand } from '../../views/integrationTests/command/saveAllCommand';
import { IntegrationTest } from '../../models/tests/integrationTest';
import { summarizeTestResult } from '../../models/tests/testResultPresentation';
import { inspectRepositoryStructure } from '../../models/diagnostics/staticDiagnostics';

suite('TC directives and presentation',()=>{
  const text=fs.readFileSync(path.resolve(__dirname,'../../../templates/IntegrationTestEditor.html'),'utf8');
  function form(input:string){
    const handler=text.slice(text.indexOf('function normalizeTestCode'),text.indexOf('async function saveAllTests'));
    return vm.runInNewContext(handler+'\nnormalizeTestCode(source)',{source:input});
  }
  const main='expect 1 {"correlation_name":"R"}';
  const save=async(s:string)=>{
    const test=IntegrationTest.create(1);
    test.setRawEvents('{}');test.setTestCode(s);
    const rendered=TestHelper.formatTestCodeAndEvents(s);
    const command=new SaveAllCommand({config:{getMessage:(key:string)=>key},rule:{getIntegrationTests:()=>[test]},
      testNumber:1,tests:[{number:1,rawEvents:'{}',testCode:form(rendered)}]} as unknown as ConstructorParameters<typeof SaveAllCommand>[0]);
    return (await (command as unknown as {getNewTests():IntegrationTest[]}).getNewTests())[0].getTestCode();
  };
  const summary=(expected:string)=>summarizeTestResult({testPath:'test_conds_1.tc',kind:'integration',
    status:'passed',expected,actualEvents:[],rulePath:'rule.co',inputHash:''});
  for(const header of ['# expected',' # 3. expect two','\ufeff# unexpected','# test {"v":"expect"}',
    '# expect not {"correlation_name":"R"}','# expect 0 {}','# '+main,
    'table_list {"T":[{"k":"unexpected"}]}','table_list {"T":[{"k":"expect not {}"}]}',
    'table_list {"T":[{"k":"}expect 1 {}"}]}','table_list default\n# expect 1 {}',
    'table_list {"T":[{"k":"expect"}]}\n# note','table_list default\n\n# expect 1 {}',
    '# first\n  # Expect result', 'table_list default','\ufefftable_list default']){
    test('preserve both header and actual assertion '+JSON.stringify(header),async()=>{
      const s=header+'\n'+main+'\n';
      assert.strictEqual(form(s),s);
      assert.strictEqual(TestHelper.isNegativeTest(s),false);
      assert.strictEqual(await save(s),s);
      assert.strictEqual(summary(s).kind,'passed');
    });
  }
  for(const sample of ['  '+main,'\t\t'+main,'\ufeff'+main,main+'\t\n',main+'\n\n','  \n'+main,'# preceding\n   '+main]){
    test('indent and terminal whitespace '+JSON.stringify(sample),async()=>assert.strictEqual(await save(sample),sample));
  }
  for(const s of ['# expect 1 {}','# unexpected value','# expect not {}','# '+main,'# note\ntable_list default\n',
    'table_list {"T":[{"key":"expect 1 {}"}]}','\ufeff# deactivated\n\n', 'table_list default']){
    test('no active assertion '+JSON.stringify(s),async()=>{
      await assert.rejects(save(s));
      assert.strictEqual(summary(s).kind,'warning');
      assert.strictEqual(summary(s).reason,'no-assertion');
      const report=await inspectRepositoryStructure([], [{path:path.join('tests','test_conds_1.tc'),code:s}]);
      assert.ok(report.some(x=>x.code==='test-without-expectation'&&x.severity==='warning'));
    });
  }
  for(const s of ['expect 1 {}','expect 0 {}','expect not {}','expect any {}','expect table_list {}',
    'expect0 {}','expect1{"k":"О"}','expectany {"k":"Ω"}','expectnot {"x":1}','expect 2 {}',
    'expect 1 {}\nexpect not {}','expect 1 {"x":"expect not {}"}']){
    test('SDK variants are not preamble only '+s,()=>{
      assert.notStrictEqual(summary(s).reason,'no-assertion');
    });
  }
  for(const s of ['expect 0 {}','expect 00 {}','expect not {}','expectnot {}','\ufeffexpect0 {}']){
    test('negative directive '+s,()=>assert.strictEqual(TestHelper.isNegativeTest(s),true));
  }
  for(const s of ['# expect not {}','expect 1 {"word":"expect 0 {}"}','table_list {"T":[{"k":"expect not {}"}]}','# expect 0 {}\n'+main]){
    test('text does not suppress Replace '+s,()=>assert.strictEqual(TestHelper.isNegativeTest(s),false));
  }
  test('duplicate source and comment do not cross during formatting',()=>{
    const source='# '+main+'\n'+main;
    const rendered=TestHelper.formatTestCodeAndEvents(source);
    assert.ok(rendered.startsWith('# '+main+'\nexpect 1 {\n'));
    assert.strictEqual(TestScenario.canonical(source),TestScenario.canonical(rendered));
  });
  test('unmodified compound source never uncomments a directive',async()=>{
    const source='# expect not {}\n'+main+'\nexpect any {}';
    assert.strictEqual(await save(source),source);
  });
  test('canonical comparison reuses the parse that validated each directive', () => {
    const source = '# expect 1 {"comment": true}\r\ntable_list {"T":[{"z":2,"a":1}]}\r\n' +
      'expect not {"v":1,"v":2}\r\nexpect any {"number":9007199254740993, }\r\n';
    const parse = TestScenario.parseScenarioObject;
    const parsedText: string[] = [];
    TestScenario.parseScenarioObject = text => { parsedText.push(text); return parse(text); };
    try {
      assert.strictEqual(TestScenario.canonical(source),
        '# expect 1 {"comment": true}\ntable_list {"T":[{"a":1,"z":2}]}\n' +
        'expect not {"v":1,"v":2}\nexpect any {"number":9007199254740993,}');
      assert.deepStrictEqual(parsedText, ['{"T":[{"z":2,"a":1}]}', '{"v":1,"v":2}', '{"number":9007199254740993, }']);
    } finally { TestScenario.parseScenarioObject = parse; }
  });
});
