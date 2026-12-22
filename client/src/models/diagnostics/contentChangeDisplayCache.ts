import * as path from 'path';
import {createHash} from 'crypto';
import {GitInventoryChangedError} from './gitChanges';

const keyFor=(file:string)=>process.platform==='win32'?path.resolve(file).toLowerCase():path.resolve(file);
const identity=(text:string|undefined)=>text===undefined?'missing':'text:'+createHash('sha256').update(text,'utf8').digest('hex');

/** Session-owned text only. Never advances a Git comparison or a test/write snapshot. */
export class ContentChangeDisplayCache {
  private readonly text=new Map<string,{value:string|undefined;bytes:number}>();
  private readonly saved=new Map<string,string>();
  private bytes=0;
  constructor(private readonly maxBytes=32*1024*1024,private readonly maxEntries=20000){}

  capture(file:string,side:'base'|'source',value:string|undefined):void{
    if(side==='source')this.saved.set(keyFor(file),identity(value));
    this.remember(file,side,value);
  }
  remember(file:string,side:'base'|'source',value:string|undefined):void{
    const key=side+'\n'+keyFor(file),size=value===undefined?0:Buffer.byteLength(value,'utf8');
    const previous=this.text.get(key);if(previous){this.bytes-=previous.bytes;this.text.delete(key);}
    if(size>this.maxBytes)return;
    this.text.set(key,{value,bytes:size});this.bytes+=size;
    while(this.bytes>this.maxBytes||this.text.size>this.maxEntries){
      const oldest=this.text.keys().next().value as string;
      this.bytes-=this.text.get(oldest).bytes;this.text.delete(oldest);
    }
  }
  get(file:string,side:'base'|'source'):{value:string|undefined}|undefined{
    const key=side+'\n'+keyFor(file),value=this.text.get(key);
    if(!value)return undefined;
    this.text.delete(key);this.text.set(key,value);
    return{value:value.value};
  }
  assertSaved(file:string,value:string|undefined):void{
    const expected=this.saved.get(keyFor(file));
    if(expected===undefined||expected!==identity(value))throw new GitInventoryChangedError();
  }
  hasSameSavedFiles(other:ContentChangeDisplayCache):boolean{
    return this.saved.size===other.saved.size&&[...this.saved].every(([file,value])=>other.saved.get(file)===value);
  }
  clear():void{this.text.clear();this.saved.clear();this.bytes=0;}
}
