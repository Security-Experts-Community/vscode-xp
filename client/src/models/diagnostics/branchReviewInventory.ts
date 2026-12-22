import * as path from 'path';
import { GitChange } from './gitChanges';
import { RepositoryInventory, IndexedRuleKind } from './repositoryIndex';
import { isProductionRepositoryPath } from '../../helpers/repositoryPaths';

const key=(file:string)=>process.platform==='win32'?path.resolve(file).toLowerCase():path.resolve(file);
const kinds:Record<string,IndexedRuleKind| 'table'>={'.xp':'normalization','.co':'correlation','.en':'enrichment',
  '.agr':'aggregation','.flt':'filter','.tl':'table'};

/** A move into the KB is new scoped content, not authority to read outside it. */
export function scopeReviewChanges(root:string,changes:readonly GitChange[]):GitChange[]{
  return changes.map(change=>{
    if(!change.previousPath)return change;
    const previous=path.relative(root,change.previousPath);
    return previous==='..'||previous.startsWith('..'+path.sep)||path.isAbsolute(previous)
      ?{path:change.path,status:'A '}:change;
  });
}

/** List-only review of a pinned Git tree: no checkout, materialization or SDK on opening. */
export function inventoryBranchPreviewOwners(root:string,sourceFiles:readonly {path:string}[],changes:readonly GitChange[]):RepositoryInventory{
  const inventory:RepositoryInventory={root,files:[],rules:[],tests:[],warnings:[],completed:true};
  const directories=new Map<string,Array<{path:string;kind:IndexedRuleKind|'table'}>>();
  for(const file of sourceFiles){
    const kind=kinds[path.extname(file.path).toLowerCase()];
    if(!kind||!isProductionRepositoryPath(root,file.path))continue;
    const parent=key(path.dirname(file.path));
    directories.set(parent,[...directories.get(parent)||[],{path:file.path,kind}]);
  }
  const found=new Map<string,{path:string;kind:IndexedRuleKind|'table'}>();
  for(const change of changes){
    let directory=path.dirname(change.path);
    for(;;){
      const match=directories.get(key(directory));
      if(match){for(const source of match)found.set(key(source.path),source);break;}
      const parent=path.dirname(directory),relative=path.relative(root,parent);
      if(parent===directory||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))break;
      directory=parent;
    }
  }
  for(const source of found.values()){
    inventory.files.push({path:source.path,code:'',size:0,hash:''});
    if(source.kind!=='table')inventory.rules.push({path:source.path,directory:path.dirname(source.path),kind:source.kind});
  }
  return inventory;
}
