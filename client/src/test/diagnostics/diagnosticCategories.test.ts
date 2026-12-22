import * as assert from 'assert';
import {categoriesFromLegacyOptions,diagnosticCategoryOptions,diagnosticCheckCategories,parseDiagnosticCheckCategories} from '../../models/diagnostics/diagnosticCategories';

suite('Diagnostic check categories',()=>{
  test('all seven nonempty combinations have exact independent structure and test stages',()=>{
    for(let mask=1;mask<8;mask++){
      const checks=diagnosticCheckCategories.filter((_category,index)=>!!(mask&(1<<index)));
      assert.deepStrictEqual(parseDiagnosticCheckCategories(checks),checks);
      const options=diagnosticCategoryOptions(checks);
      assert.strictEqual(options.checkStructure,!!(mask&1));
      assert.strictEqual(options.runSdk,!!(mask&6));
      assert.deepStrictEqual(options.testKinds,[...(mask&2?['normalization','correlation-unit']:[]),...(mask&4?['integration']:[])]);
    }
  });
  test('empty, absent and unknown selections are rejected instead of silently running everything',()=>{
    for(const value of [[],undefined,null,'unit',['sdk'],['unit','invalid'],[1]])
      assert.strictEqual(parseDiagnosticCheckCategories(value),undefined);
    assert.deepStrictEqual(parseDiagnosticCheckCategories(['unit','structure','unit']),['structure','unit']);
  });
  test('explicit legacy runSdk and localization-only API options keep their old test meaning',()=>{
    assert.deepStrictEqual(categoriesFromLegacyOptions({runSdk:true}),['structure','unit','integration']);
    assert.deepStrictEqual(categoriesFromLegacyOptions({runSdk:false,localizations:false}),['structure']);
    assert.deepStrictEqual(categoriesFromLegacyOptions({runSdk:true,checkStructure:false,testKinds:['integration']}),['integration']);
    assert.deepStrictEqual(categoriesFromLegacyOptions({runSdk:false,localizations:true}),['structure','unit','integration']);
  });
});
