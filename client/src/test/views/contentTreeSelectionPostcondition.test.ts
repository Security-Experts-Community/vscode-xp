import * as assert from 'assert';
import { ContentTreeSelection } from '../../views/contentTree/contentTreeSelection';

suite('Object Tree reveal postcondition recovery',()=>{
  test('a silent native no-op performs one root reset and resolves a fresh owner',async()=>{
    let resolved=0,reset=0,verified=0;const attempts:string[]=[],errors:unknown[]=[];
    const selection=new ContentTreeSelection<string>(async file=>`${file}-${++resolved}`,
      async item=>{attempts.push(item);},error=>errors.push(error),undefined,()=>{reset++;},()=>++verified>1);
    await selection.request('rule');assert.deepStrictEqual(attempts,['rule-1','rule-2']);
    assert.strictEqual(reset,1);assert.deepStrictEqual(errors,[]);selection.dispose();
  });
  test('permanent missing selection is bounded and does not poison a later navigation',async()=>{
    let reset=0,valid=false;const attempts:string[]=[],errors:unknown[]=[];
    const selection=new ContentTreeSelection<string>(async file=>file,async item=>{attempts.push(item);},
      error=>errors.push(error),undefined,()=>{reset++;},()=>valid);
    await selection.request('missing');assert.deepStrictEqual(attempts,['missing','missing']);
    assert.strictEqual(reset,1);assert.strictEqual(errors.length,1);
    valid=true;await selection.request('current');assert.deepStrictEqual(attempts,['missing','missing','current']);
    assert.strictEqual(reset,1);selection.dispose();
  });
  test('a newer tab supersedes a pending postcondition before any stale reset',async()=>{
    let entered:()=>void,release:(value:boolean)=>void,reset=0;
    const reached=new Promise<void>(resolve=>entered=resolve),gate=new Promise<boolean>(resolve=>release=resolve),attempts:string[]=[];
    const selection=new ContentTreeSelection<string>(async file=>file,async item=>{attempts.push(item);},
      error=>{throw error;},undefined,()=>{reset++;},item=>{if(item==='old'){entered();return gate;}return true;});
    const first=selection.request('old');await reached;const latest=selection.request('current');release(false);
    await Promise.all([first,latest]);assert.deepStrictEqual(attempts,['old','current']);assert.strictEqual(reset,0);selection.dispose();
  });
  test('hidden navigation is deferred and never recovers the obsolete visible request',async()=>{
    let entered:()=>void,release:(value:boolean)=>void,reset=0;
    const reached=new Promise<void>(resolve=>entered=resolve),gate=new Promise<boolean>(resolve=>release=resolve),attempts:string[]=[];
    const selection=new ContentTreeSelection<string>(async file=>file,async item=>{attempts.push(item);},
      error=>{throw error;},undefined,()=>{reset++;},item=>{if(item==='old'){entered();return gate;}return true;});
    const first=selection.request('old');await reached;const hidden=selection.setVisible(false);selection.request('current');release(false);
    await Promise.all([first,hidden]);assert.deepStrictEqual(attempts,['old']);assert.strictEqual(reset,0);
    await selection.setVisible(true);assert.deepStrictEqual(attempts,['old','current']);assert.strictEqual(reset,0);selection.dispose();
  });
  test('disposing while native selection settles prevents reset, retry and late error',async()=>{
    let entered:()=>void,release:(value:boolean)=>void,reset=0;const errors:unknown[]=[];
    const reached=new Promise<void>(resolve=>entered=resolve),gate=new Promise<boolean>(resolve=>release=resolve),attempts:string[]=[];
    const selection=new ContentTreeSelection<string>(async file=>file,async item=>{attempts.push(item);},error=>errors.push(error),
      undefined,()=>{reset++;},()=>{entered();return gate;});
    const first=selection.request('closed');await reached;selection.dispose();release(false);await first;
    assert.deepStrictEqual(attempts,['closed']);assert.strictEqual(reset,0);assert.deepStrictEqual(errors,[]);
  });
  test('an unselected search fallback is not mistaken for a failed selection',async()=>{
    let verified=0,reset=0;const attempts:{item:string;select:boolean}[]=[];
    const selection=new ContentTreeSelection<string>(async()=>undefined,async(item,select)=>{attempts.push({item,select});},
      error=>{throw error;},async()=>'fallback',()=>{reset++;},()=>{verified++;return false;});
    await selection.request('outside-filter');assert.deepStrictEqual(attempts,[{item:'fallback',select:false}]);
    assert.strictEqual(verified,0);assert.strictEqual(reset,0);selection.dispose();
  });
});
