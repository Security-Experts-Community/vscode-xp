import * as path from 'path';

interface ContentCheckFreshnessState {
  inputFiles: string[];
  inputCount: number;
  resultFiles: string[];
  resultCount: number;
  dirtyFiles: string[];
  dirtyCount: number;
  referencesChanged: boolean;
  referenceStale: boolean;
  environmentStale: boolean;
  replacedResults: boolean;
  stale: boolean;
}

export function isContentCheckInput(relativePath: string): boolean {
  const segments=relativePath.split(/[\\/]+/);
  if(segments.some(segment=>['..','.git','.xp','node_modules','output','out','dist'].includes(segment.toLowerCase())))return false;
  const name=segments[segments.length-1];
  return /\.(xp|co|en|agr|flt|tl|csv)$/i.test(name)||
    /^(metainfo|i18n_(ru|en))\.ya?ml$/i.test(name)||
    /^(norm_\d+\.js|raw_\d+\.txt|test_\d+\.sc|test_conds_\d+\.tc|raw_events_\d+\.json)$/i.test(name)||
    segments[0].toLowerCase()==='common'&&/\.(json|ya?ml|txt)$/i.test(name);
}

/** Notifications annotate the view. The runner and writer retain their byte-level admission checks. */
export class ContentCheckFreshness {
  private readonly inputFiles=new Set<string>();
  private readonly resultFiles=new Set<string>();
  private dirtyFiles:string[]=[];
  private hasResults=false;
  private referencesChanged=false;
  private referenceStale=false;
  private environmentStale=false;
  private replacedResults=false;

  fileChanged(file:string,listInput:boolean):void{
    if(listInput)this.inputFiles.add(file);
    if(this.hasResults)this.resultFiles.add(file);
  }

  referenceChanged():void{
    this.referencesChanged=true;
    if(this.hasResults)this.referenceStale=true;
  }

  environmentChanged():void{if(this.hasResults)this.environmentStale=true;}
  setDirtyFiles(files:string[]):void{this.dirtyFiles=files;}
  setReplacedResults(replaced:boolean):void{this.replacedResults=replaced;}

  refreshInputs():void{this.inputFiles.clear();this.referencesChanged=false;}

  resetResults():void{
    this.resultFiles.clear();this.hasResults=false;this.referenceStale=false;
    this.environmentStale=false;this.replacedResults=false;
  }

  completeRun():void{this.hasResults=true;}

  reset():void{this.refreshInputs();this.resetResults();this.dirtyFiles=[];}

  get mayHaveStaleFiles():boolean{return this.resultFiles.size>0||this.referenceStale||this.environmentStale;}

  staleForFiles(files:readonly string[]):boolean{
    if(this.referenceStale||this.environmentStale)return true;
    const canonical=(file:string)=>process.platform==='win32'?file.toLowerCase():file;
    const key=(file:string)=>canonical(path.normalize(file));
    const selected=new Set(files.map(key));
    // Source and shared context files may change any owner's SDK graph. Case
    // inputs and localization YAML are bound to their specific test or owner.
    return [...this.resultFiles].some(file=>selected.has(key(file))||
      /\.(xp|co|en|agr|flt|tl|csv)$/i.test(file)||/^common[\\/]/i.test(file));
  }

  state():ContentCheckFreshnessState{
    return {
      inputFiles:[...this.inputFiles].sort().slice(0,20),inputCount:this.inputFiles.size,
      resultFiles:[...this.resultFiles].sort().slice(0,20),resultCount:this.resultFiles.size,
      dirtyFiles:[...this.dirtyFiles].sort().slice(0,20),dirtyCount:this.dirtyFiles.length,
      referencesChanged:this.referencesChanged,referenceStale:this.referenceStale,
      environmentStale:this.environmentStale,replacedResults:this.replacedResults,
      stale:this.resultFiles.size>0||this.referenceStale||this.environmentStale||this.replacedResults
    };
  }
}
