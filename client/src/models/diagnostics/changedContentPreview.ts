import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';
import type { IndexedRuleKind,RepositoryInventory } from './repositoryIndex';
import { isWithinDirectory } from './diagnosticsConfiguration';
import { isProductionRepositoryPath } from '../../helpers/repositoryPaths';

const kinds:Record<string,IndexedRuleKind|'table'>={'.xp':'normalization','.co':'correlation','.en':'enrichment',
  '.agr':'aggregation','.flt':'filter','.tl':'table'};
const canonical=(file:string)=>process.platform==='win32'?path.resolve(file).toLowerCase():path.resolve(file);

/** A list-only owner inventory: inspect changed ancestors, never scan/read the complete KB. */
export async function inventoryContentPreviewOwners(root:string,paths:readonly string[],token?:vscode.CancellationToken,
  onProgress?:(completed:number,total:number,file:string)=>void):Promise<RepositoryInventory>{
  const result:RepositoryInventory={root:path.resolve(root),files:[],rules:[],tests:[],warnings:[],completed:true};
  const visited=new Map<string,Promise<boolean>>(),sources=new Set<string>();
  const inspect=(directory:string):Promise<boolean>=>{
    const key=canonical(directory);
    let pending=visited.get(key);
    if(!pending){
      pending=(async()=>{
        if(token?.isCancellationRequested)return false;
        try{
          if(canonical(await fs.promises.realpath(directory))!==key){
            result.warnings.push('Skipped linked content directory: '+directory);return false;
          }
          const entries=await fs.promises.readdir(directory,{withFileTypes:true});
          let found=false;
          for(const entry of entries){
            const file=path.join(directory,entry.name),kind=kinds[path.extname(entry.name).toLowerCase()];
            if(!kind||!entry.isFile()||!isProductionRepositoryPath(result.root,file))continue;
            found=true;
            if(sources.has(canonical(file)))continue;
            sources.add(canonical(file));
            result.files.push({path:file,code:'',size:0,hash:''});
            if(kind!=='table')result.rules.push({path:file,directory,kind});
          }
          return found;
        }catch(error){
          if(error.code!=='ENOENT'){result.completed=false;result.warnings.push(directory+': '+error.message);}
          return false;
        }
      })();
      visited.set(key,pending);
    }
    return pending;
  };
  const selected=[...new Map(paths.map(file=>[canonical(file),path.resolve(file)])).values()];
  onProgress?.(0,selected.length,'');
  for(const [index,file]of selected.entries()){
    if(token?.isCancellationRequested){result.completed=false;break;}
    if(isWithinDirectory(result.root,file)){
      let directory=path.dirname(file);
      while(isWithinDirectory(result.root,directory)){
        if(token?.isCancellationRequested){result.completed=false;break;}
        if(await inspect(directory))break;
        const parent=path.dirname(directory);if(parent===directory)break;directory=parent;
      }
    }
    onProgress?.(index+1,selected.length,file);
  }
  if(token?.isCancellationRequested)result.completed=false;
  result.rules.sort((a,b)=>a.path.localeCompare(b.path));result.files.sort((a,b)=>a.path.localeCompare(b.path));
  return result;
}
