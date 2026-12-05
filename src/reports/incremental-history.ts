import { isFinancingEvent } from '../core/financing-types.js';
import { isOtcEvent } from '../core/otc-types.js';
import { isDeepStrictEqual, types } from 'node:util';
import { serialize } from 'node:v8';
import { copyHistoryWire, HistoricalReplayCache, type EngineOptions } from '../core/engine.js';
import type { AccountingEvent, Instrument } from '../core/types.js';
import { nativeHistoricalModulesEligible, retainedCurrencyProfile } from '../core/module-eligibility.js';
import { assembleHistoryMark, ledgerHistory, linkHistory, validateHistory, valueHistoryMark, type HistorySnapshot, type LedgerHistoryInput } from './ledger-history.js';

export interface IncrementalHistoryOptions {
  checkpointStride?:number;
  checkpointRetention?:'recent'|'coverage';
  scopeRetention?:'latest'|'sticky';
  bookValuationReuse?:boolean;
  maxCheckpoints?:number;
  maxEvents?:number;
  /** Serialized bytes of selected source, query metadata, valuations and accounting state. */
  maxBytes?:number;
}
const emptyStats=()=>({replayedEvents:0,reusedSnapshots:0,subsetSnapshots:0,restoredDate:null as string|null,
  checkpointCount:0,checkpointBytes:0,retainedBytes:0,fallback:false,transient:false});
// Inputs needed to consolidate an already valued row for a different set
// of books. The arrays share the report's original state iteration order.
type BookCapital={contributedCapital:string;purchasedAccrued?:string};
type CachedMark={prices:Record<string,string>;snapshot:HistorySnapshot;bookCapital?:BookCapital[]};

function subsetMark(mark:CachedMark,selected:Set<string>,capital:BookCapital[]):HistorySnapshot {
  const portfolios:HistorySnapshot['portfolios']=[],states:BookCapital[]=[];
  for(const [i,row] of mark.snapshot.portfolios.entries()){
    if(selected.has(row.portfolioId)){
      portfolios.push(structuredClone(row));states.push(capital[i]);
    }
  }
  return assembleHistoryMark(mark.snapshot.date,portfolios,states);
}

// Retention is transparent for ordinary JSON-shaped API inputs. Accessors,
// proxies, exotic prototypes and opaque extensions go directly to canonical
// replay, which preserves their original callback and error semantics.
function plainWire(value:unknown,ancestors:Set<object>):boolean {
  if(value===null||value===undefined||typeof value==='string'||typeof value==='boolean'||typeof value==='number')return true;
  if(typeof value!=='object'||types.isProxy(value)||ancestors.size>=64||ancestors.has(value))return false;
  const prototype=Object.getPrototypeOf(value),array=Array.isArray(value);
  if(array?prototype!==Array.prototype:prototype!==Object.prototype&&prototype!==null)return false;
  ancestors.add(value);
  let entries=0;
  for(const key of Reflect.ownKeys(value)){
    if(array&&key==='length')continue;
    if(typeof key!=='string'||(array&&!/^(0|[1-9]\d*)$/.test(key)))return false;
    const descriptor=Object.getOwnPropertyDescriptor(value,key)!;
    if(!descriptor.enumerable||!Object.hasOwn(descriptor,'value')||!plainWire(descriptor.value,ancestors))return false;
    entries++;
  }
  ancestors.delete(value);
  return !array||entries===value.length;
}

export class IncrementalLedgerHistory {
  readonly #stride:number;
  readonly #coverage:boolean;
  readonly #sticky:boolean;
  readonly #reuseBooks:boolean;
  readonly #count:number;
  readonly #events:number;
  readonly #bytes:number;
  readonly #replay=new HistoricalReplayCache();
  #marks=new Map<string,CachedMark>();
  #portfolioIds?:string[];
  #knownAt?:string;
  #pendingScope?:Buffer;
  #committedBytes=0;
  #stats=emptyStats();
  constructor({checkpointStride=16,maxCheckpoints=16,maxEvents=250000,maxBytes=96*1024*1024,
    checkpointRetention='coverage',scopeRetention='sticky',bookValuationReuse=true}:IncrementalHistoryOptions={}) {
    if(!['recent','coverage'].includes(checkpointRetention)||!['latest','sticky'].includes(scopeRetention))throw new Error('Invalid history retention policy');
    if(typeof bookValuationReuse!=='boolean')throw new Error('Invalid book valuation reuse policy');
    this.#reuseBooks=bookValuationReuse;
    this.#coverage=checkpointRetention==='coverage';this.#sticky=scopeRetention==='sticky';
    if(!Number.isSafeInteger(checkpointStride)||checkpointStride<1)throw new Error('Checkpoint stride must be a positive integer');
    for(const value of [maxCheckpoints,maxEvents,maxBytes])if(!Number.isSafeInteger(value)||value<0)throw new Error('History bounds must be nonnegative integers');
    this.#stride=checkpointStride;this.#count=maxCheckpoints;this.#events=maxEvents;this.#bytes=maxBytes;
  }
  get stats(){return {...this.#stats};}
  clear(){this.#replay.clear();this.#marks.clear();this.#portfolioIds=undefined;this.#knownAt=undefined;this.#pendingScope=undefined;this.#committedBytes=0;this.#stats=emptyStats();}
  project(instruments:Instrument[],events:AccountingEvent[],input:LedgerHistoryInput,options:EngineOptions={}) {
    if(!this.#count||!this.#bytes||!this.#events||!nativeHistoricalModulesEligible()||!Array.isArray(events)||
      !Array.isArray(instruments)||options===null||!plainWire([options,input,instruments,events],new Set())||events.some(event=>isFinancingEvent(event.type))||events.some(e=>isOtcEvent(e.type))||!instruments.every(retainedCurrencyProfile)||options.modules!==undefined||events.length>this.#events){
      this.clear();this.#stats.fallback=true;
      return ledgerHistory(instruments,events,input,options);
    }
    const {selected,horizon,visitOrder}=validateHistory(input);
    const run=this.#replay.begin(instruments,events,horizon,options,visitOrder);
    const booksMatch=isDeepStrictEqual(this.#portfolioIds,input.portfolioIds);
    const canUseFullMarks=this.#reuseBooks&&this.#portfolioIds===undefined&&selected!==undefined;
    // A new knowledge or portfolio view can borrow the published prefix
    // without evicting it. Promote an alternate view on its second request.
    const differentScope=this.#sticky&&run.compatible&&(!booksMatch||this.#knownAt!==input.knownAt);
    const scope=differentScope?serialize([input.portfolioIds,input.knownAt]):undefined;
    const transient=scope!==undefined&&!this.#pendingScope?.equals(scope);
    const last=input.checkpoints.length-1;
    const stride=this.#coverage&&this.#count>1?Math.max(this.#stride,Math.ceil(last/(this.#count-1))):this.#stride;
    const snapshots:HistorySnapshot[]=[];
    const marks=new Map<string,CachedMark>();
    let started=false,reusedSnapshots=0,subsetSnapshots=0;
    for(const [index,mark] of input.checkpoints.entries()){
      const old=run.compatible&&(booksMatch||canUseFullMarks)&&(!run.changedDate||mark.date<run.changedDate)?this.#marks.get(mark.date):undefined;
      if(old&&isDeepStrictEqual(old.prices,mark.prices)){
        if(booksMatch){
          if(!transient)marks.set(mark.date,old);
          snapshots.push(structuredClone(old.snapshot));reusedSnapshots++;
          continue;
        }
        if(old.bookCapital&&selected){
          const snapshot=subsetMark(old,selected,old.bookCapital);
          if(!transient)marks.set(mark.date,{prices:old.prices,snapshot:structuredClone(snapshot)});
          snapshots.push(snapshot);reusedSnapshots++;subsetSnapshots++;
          continue;
        }
      }
      if(!started){run.restoreThrough(mark.date);started=true;}
      run.cursor.advanceThrough(mark.date);
      const snapshot=valueHistoryMark(run.cursor,mark,selected);
      snapshots.push(snapshot);
      if(!transient){
        const saved:CachedMark={prices:copyHistoryWire(mark.prices),snapshot:structuredClone(snapshot)};
        if(this.#reuseBooks&&selected===undefined){
          saved.bookCapital=snapshot.portfolios.map(row=>{
            const state=run.cursor.states.get(row.portfolioId)!;
            return {contributedCapital:state.contributedCapital,purchasedAccrued:state.purchasedAccrued};
          });
        }
        marks.set(mark.date,saved);
        const scheduled=this.#coverage?this.#count>1&&index%stride===0:(index+1)%stride===0;
        if(scheduled||index===last)run.capture(this.#count,this.#bytes,mark.date,this.#coverage);
      }
    }
    const result=linkHistory(input,snapshots);
    if(transient){
      // The pending scope is retained only if it fits the same byte budget.
      this.#pendingScope=this.#committedBytes+scope.length<=this.#bytes?scope:undefined;
      this.#stats={...this.#stats,replayedEvents:run.replayedEvents,reusedSnapshots,subsetSnapshots,restoredDate:run.restoredDate,
        retainedBytes:this.#committedBytes+(this.#pendingScope?.length??0),transient:true};
      return result;
    }
    const retainedBytes=run.sourceBytes()+serialize([marks,input.portfolioIds,input.knownAt]).length+run.checkpointBytes;
    if(retainedBytes<=this.#bytes){
      run.commit();this.#marks=marks;this.#portfolioIds=input.portfolioIds?.slice();this.#knownAt=input.knownAt;
      this.#committedBytes=retainedBytes;this.#pendingScope=undefined;
      this.#stats={replayedEvents:run.replayedEvents,reusedSnapshots,subsetSnapshots,restoredDate:run.restoredDate,
        checkpointCount:run.checkpointCount,checkpointBytes:run.checkpointBytes,retainedBytes,fallback:false,transient:false};
    }else{
      this.clear();this.#stats={...this.#stats,replayedEvents:run.replayedEvents,reusedSnapshots,subsetSnapshots,restoredDate:run.restoredDate,fallback:true};
    }
    return result;
  }
}
