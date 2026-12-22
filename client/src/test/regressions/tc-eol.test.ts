import * as assert from 'assert';
import { TestHelper } from '../../helpers/testHelper';
import { SaveAllCommand } from '../../views/integrationTests/command/saveAllCommand';
import { IntegrationTest } from '../../models/tests/integrationTest';
import { TestStatus } from '../../models/tests/testStatus';

suite('IT untouched source lines and transport EOL',()=>{
  const plain='expect 1 {"z":"last","a":"first"}';
  const lf=(s:string)=>s.replace(/\r\n?/g,'\n');
  async function save(tc=plain,raw='{}',t=(s:string)=>s,r=(s:string)=>s,alreadyPassed=true){
    const original=IntegrationTest.create(1);
    original.setTestCode(tc);original.setRawEvents(raw);if(alreadyPassed) original.setStatus(TestStatus.Success);
    const draft={number:1,rawEvents:r(lf(raw)),testCode:t(lf(TestHelper.formatTestCodeAndEvents(tc)))};
    const command:any=new SaveAllCommand({rule:{getIntegrationTests:()=>[original]},config:{getMessage:(key:string)=>key},testNumber:1,tests:[draft]} as any);
    return (await command.getNewTests())[0] as IntegrationTest;
  }
  for(const [suffix,seq] of Object.entries({unix:'\n',windows:'\r\n',cr:'\r',mixed:'\r\n\r\n\r',two:'\r\n\n',multi:'\r\r',untouched:''})){
    for(const [kind,head]of [['single','{"k":"1"}'],['many','{"k":"0"}\r\n{"k":"1"}'],['text',' x  \ntext '],['slash','foo\\\nbar'],['escaped','{"s":"\\r\\n"}']] ){
      const before=head+seq;
      test('unchanged '+kind+' '+suffix,async()=>{
        const result=await save(plain,before);
        assert.strictEqual(result.getRawEvents(),before);
        assert.strictEqual(result.getTestCode(),plain);
        assert.strictEqual(result.getStatus(),TestStatus.Success);
      });
      test('only TC changed '+kind+' '+suffix,async()=>{
        const result=await save(plain,before,s=>s+'\n# revision');
        assert.strictEqual(result.getRawEvents(),before);
        assert.strictEqual(result.getTestCode().split(/\r?\n/)[0],plain);
        assert.strictEqual(result.getStatus(),TestStatus.Unknown);
      });
    }
    test('raw edited in one existing line '+suffix,async()=>{
      const before='{"n":1}\n{"n":2}\r\n{"n":3}'+seq;
      const result=await save(plain,before,s=>s,x=>x.replace('"n":2','"n":8'));
      assert.strictEqual(result.getRawEvents(),before.replace('"n":2','"n":8'));
      assert.strictEqual(result.getStatus(),TestStatus.Unknown);
    });
  }
  const sources=[
    plain+'\nexpect not {"z":true, "a":null}',
    '# expect 1 {"z":"last","a":"first"}\n'+plain,
    '\uFEFF# 😀\r\n'+plain+'\r\n',
    'table_list {"T":[{"k":"a","z":3,"a":0}]}\n'+plain,
    'table_list {"T":[{"k":"b","z":4,"a":0}]}\r\n'+plain+'\n# finish',
    'expect 1 {"z":1,"z":2,"a":3}\n'+plain,
    'expect 1 {"z":"\\u0061","a":0}\n'+plain,
    'expect 1 {"z":9007199254740993,"a":0}\n'+plain,
    'expect 1 {"z":"#","a":"{\\\"x\\\":1}"}\n'+plain,
    'expect any {"z":1,"a":2}\n'+plain,
    'expect not table_list {"T":[{"name":"seed"}]}\n'+plain,
    'table_list default\n\n'+plain+'\nexpect table_list {"T":[]}'
  ];
  for (const [i,tc]of sources.entries()){
    const eol=tc.includes('\r\n')?'\r\n':'\n';
    test('append comment '+i,async()=>{
      const t=await save(tc,'{}',s=>s+'\n# edited');
      assert.strictEqual(t.getTestCode(),tc+eol+'# edited');
    });
    test('prepend comment '+i,async()=>{
      const t=await save(tc,'{}',s=>s.replace(/^\uFEFF?/,'$&# inserted\n'));
      assert.strictEqual(t.getTestCode(),tc.replace(/^\uFEFF?/,'$&# inserted'+eol));
    });
    test('keep other directives on manual edit '+i,async()=>{
      const t=await save(tc,'{}',s=>s.replace('"first"','"edited"'));
      assert.ok(t.getTestCode().includes('"edited"'));
      const before=tc.split(/\r?\n/),after=t.getTestCode().split(/\r?\n/);
      assert.strictEqual(before.length,after.length);
      const ix=before.findIndex(line=>line.includes('"first"'));
      for(let j=0;j<before.length;j++)if(j!==ix)assert.strictEqual(after[j],before[j]);
    });
  }
  for(const code of ['expect 1 {"k":"v"}\nexpect not {"k":"v"}','expect 1 {"k":0}\nexpect 1 {"k":0}']){
    test('equal text only second changed '+code.length,async()=>{
      const result=await save(code,'{}',s=>{
        const i=s.lastIndexOf('"k"');return s.slice(0,i)+'"changed"'+s.slice(i+3);
      });
      assert.strictEqual(result.getTestCode().split('\n')[0],code.split('\n')[0]);
      assert.ok(result.getTestCode().split('\n')[1].includes('"changed"'));
    });
  }
  test('manual deletion of first repeated key is kept',async()=>{
    const result=await save('expect 1 {"k":1,"k":2,"a":3}','{}',s=>s.replace('"k":1,',''));
    assert.strictEqual(result.getTestCode(),'expect 1 {"k":2,"a":3}');
  });
  test('raw newline deletion is kept',async()=>{
    const result=await save(plain,'{"x":1}\r',s=>s,s=>s.trimEnd());
    assert.strictEqual(result.getRawEvents(),'{"x":1}');
  });
  test('line split in JSON must still be compacted',async()=>{
    const result=await save('expect 1 {\n"a":1\n}','{}',s=>s+'\n# edit');
    assert.strictEqual(result.getTestCode(),'expect 1 {"a":1}\n# edit');
  });
  test('a byte-identical draft still rejects broken JSON', async () => {
    for (const code of ['expect 1 {"value": }', 'expect 1 {"value": 1},'])
      await assert.rejects(save(code, undefined, undefined, undefined, false), /InvalidJsonInTestCode/);
    await assert.rejects(save('expect 1{"value": }', undefined, undefined, undefined, false), /InvalidJsonInTestCode/);
  });
  test('format-only draft keeps source bytes and status after JSON validation', async () => {
    const raw = '{"raw":"value"}\r';
    const code = '  expect 1 {"z":"\\u0061","a":"b"}\r\n';
    const result = await save(code, raw, () => '  expect 1 {\n "a": "b",\n "z": "a"\n}\n');
    assert.strictEqual(result.getTestCode(), code);
    assert.strictEqual(result.getRawEvents(), raw);
    assert.strictEqual(result.getStatus(), TestStatus.Success);
  });
  test('a numeric edit and an SDK trailing comma are not collapsed into a no-op', async () => {
    const code = 'expect 1 {"precision":9007199254740993,"minus":-0, }\n';
    assert.strictEqual((await save(code)).getTestCode(), code);
    const result = await save(code, '{}', draft => draft.replace('9007199254740993', '9007199254740995'));
    assert.strictEqual(result.getTestCode(), code.replace('9007199254740993', '9007199254740995'));
    assert.strictEqual(result.getStatus(), TestStatus.Unknown);
  });
});
