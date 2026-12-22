import * as assert from 'assert';
import { parseTestTables, updateTestTable, addTestTable, removeTestTable, validateTestTables } from '../../helpers/testTableModel';
import { TestHelper } from '../../helpers/testHelper';
import { TestScenario } from '../../helpers/testScenario';
import { sdkAssertionScenario } from '../../models/tests/sdkAssertionScenario';
import { formatChangedTableBlocks } from '../../views/testTables/testCodePresentation';

suite('Negative table assertions and opaque duplicate rows',()=>{
  const table='{"T":[{"k":"seed"}]}',other='{"T":[{"k":"other"}]}';
  const base='table_list '+table, expected='expect table_list '+table, negative='expect not table_list '+other;
  const normalized=(v:string)=>v.replace(/"(?:\\[\s\S]|[^"\\])*"|\s+/g,q=>q[0]==='"'?q:'');
  const read=(x:string)=>parseTestTables(x).blocks as Array<any>;
  const directives=(x:string)=>new TestScenario(x).directives as Array<any>;
  for(const [name,head]of [['standard','expect not table_list '],['tab','expect\tnot\ttable_list '],
    ['extra','expect  not  table_list '],['tight','expect not table_list'],['spaces','  expect not table_list '],
    ['sig','\uFEFFexpect not table_list '],['compact','expectnot table_list '],['attached','expect nottable_list ']]){
    const src=head+other;
    test('find table '+name,()=>{
      const blocks=read(src);
      assert.strictEqual(blocks.length,1);assert.strictEqual(blocks[0].phase,'expectation');
      assert.strictEqual(blocks[0].negated,true);assert.strictEqual(src.slice(blocks[0].jsonStart,blocks[0].jsonEnd),other);
    });
    test('match spans '+name,()=>{
      const list=directives(src);assert.strictEqual(list.length,1);assert.strictEqual(list[0].kind,'expectation');
      assert.strictEqual(list[0].cardinality,'table_list');assert.strictEqual(list[0].negated,true);
      assert.strictEqual(src.slice(list[0].jsonStart,list[0].jsonEnd),other);
    });
    test('preserve NOT and field '+name,()=>{
      const edited=updateTestTable(src,0,'T',[{k:'changed'}]);
      assert.strictEqual(edited,src.replace('other','changed'));
      const shown=formatChangedTableBlocks(src,edited);
      assert.strictEqual(normalized(shown),normalized(edited));
      const saved=TestHelper.compressTestCodePreservingLayout(shown);
      assert.strictEqual(saved,edited);
    });
    test('format save '+name,()=>{
      const printed=TestHelper.formatTestCodeAndEvents(src);
      assert.strictEqual(TestHelper.compressTestCodePreservingLayout(printed),src);
      assert.strictEqual(TestScenario.canonical(printed),TestScenario.canonical(src));
    });
    test('refuse auto update '+name,()=>{
      assert.throws(()=>new TestScenario(src).getSinglePositiveExpectation());
      assert.throws(()=>new TestScenario(src+'\nexpect 1 {}').getSinglePositiveExpectation());
    });
    test('do not sanitize table column '+name,()=>{
      const test=src.replace('"T"','"_rule"');
      assert.strictEqual(sdkAssertionScenario(test),test);
    });
  }
  for(const [i,src]of [base+'\n'+negative+'\n'+expected,base+'\n'+expected+'\n'+negative,negative+'\r\n'+base+'\r\n'+expected].entries()){
    test('mixed directive order '+i,()=>{
      const all=read(src);
      assert.strictEqual(all.length,3);assert.strictEqual(all.filter(x=>x.negated).length,1);
      const n=all.findIndex(x=>x.negated),next=updateTestTable(src,n,'T',[{k:'updated'}]);
      assert.strictEqual(next,src.replace('other','updated'));
      const removed=removeTestTable(src,n,'T');
      assert.ok(removed.includes(base)&&removed.includes(expected)&&!removed.includes('expect not'));
    });
    test('add positive side only '+i,()=>{
      const added=addTestTable(src,'expectation','Added',[{k:'another'}]);
      const all=read(added);assert.strictEqual(all.length,3);
      assert.deepStrictEqual(all.find(x=>x.negated).tables,{T:[{k:'other'}]});
      assert.ok(all.find(x=>!x.negated&&x.phase==='expectation').tables.Added);
    });
  }
  for(const [i,code]of ['# expect not table_list '+other,'expect not {"k":"expect not table_list {}"}','expect 0 table_list '+table,
    'expect 1 table_list '+table,'expect any table_list '+table,'expected not table_list '+table,'myexpect not table_list '+table].entries()){
    test('not a table directive '+i,()=>assert.strictEqual(read(code).length,0));
  }
  for(const head of ['table_list ','expect table_list ','expect not table_list ']){
    for(const [i,member]of ['"k":1,"k":2','"k":1,"\\u006b":2','"k":{"x":1,"x":2}','"k":[{"x":1,"x":2}]'].entries()){
      const code=head+'{"T":[{'+member+'}]}';
      test('ambiguous member protected '+head+i,()=>{
        const result=parseTestTables(code);
        assert.strictEqual(result.blocks.length,0);
        assert.ok(result.issues.some(x=>x.code==='unsupported-table-directive'));
        assert.throws(()=>updateTestTable(code,0,'T',[{k:'replacement'}]));
        assert.strictEqual(formatChangedTableBlocks('',code),code);
      });
    }
  }
  test('adding positive when only negative exists keeps both',()=>{
    const changed=addTestTable(negative,'expectation','T',[{k:'seed'}]);
    assert.strictEqual(changed,negative+'\n'+expected);
  });
  test('do not require unasserted columns',()=>{
    const schema=[{name:'T',columns:[{name:'k',type:'String',nullable:false},{name:'required',type:'Number',nullable:false}]}];
    assert.strictEqual(read(negative).length,1);
    assert.deepStrictEqual(validateTestTables(negative,schema),[]);
  });
  test('negative value checked against column type',()=>{
    const schema=[{name:'T',columns:[{name:'k',type:'String',nullable:false}]}];
    const code='expect not table_list {"T":[{"k":42}]}';
    assert.ok(validateTestTables(code,schema).some(x=>x.code==='wrong-type'&&x.table==='T'&&x.column==='k'));
  });
});
