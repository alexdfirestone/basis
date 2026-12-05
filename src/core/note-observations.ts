import {D,positive,validDate} from './money.js';
import {marketTimestamp as validTimestamp} from './market-data.js';
import {noteId,noteKeys} from '../instruments/memory-note.js';
import type {Instrument} from './types.js';
import type {NoteObservation,NoteResult} from './memory-note-types.js';
import {isDeepStrictEqual} from 'node:util';
const resultKey=Symbol('immutable note observations');
type Observed=Instrument&{[resultKey]?:readonly NoteResult[]};
export function noteResults(i:Instrument):readonly NoteResult[]{return (i as Observed)[resultKey]??[]}
export function bindNoteObservations(instruments:Map<string,Instrument>,facts:readonly NoteObservation[],knownAt?:string){
 if(knownAt)validTimestamp(knownAt);
 const ids=new Map<string,NoteObservation>(),replaced=new Map<string,string>();
 for(const f of facts){
  noteKeys(f,['id','type','instrumentId','effectiveDate','recordedAt','supersedes','index','levels','sourceRef','observedCloseAt','evidenceAvailableAt']);
  const i=instruments.get(f.instrumentId);if(f.type!=='NOTE_OBSERVATION'||!i?.noteTerms||!Number.isSafeInteger(f.index)||f.index<1||f.index>i.noteTerms.periods.length)throw new Error('Unknown note or observation index');
  noteId(f.id);noteId(f.sourceRef);validDate(f.effectiveDate);for(const ts of [f.observedCloseAt,f.evidenceAvailableAt,f.recordedAt])validTimestamp(ts);
  const t=i.noteTerms;if(t.periods[f.index-1].fixDate!==f.effectiveDate||f.observedCloseAt.slice(0,10)!==f.effectiveDate||Date.parse(f.observedCloseAt)>Date.parse(f.evidenceAvailableAt)||Date.parse(f.evidenceAvailableAt)>Date.parse(f.recordedAt))throw new Error('Invalid contractual observation date or availability');
  noteKeys(f.levels,t.underliers.map(x=>x.id));for(const x of t.underliers){if(!Object.hasOwn(f.levels,x.id))throw new Error('Missing reference closing level');positive(f.levels[x.id],'observed closing level',true)}
  const prev=ids.get(f.id);if(prev&&!isDeepStrictEqual(prev,f))throw new Error('Instrument fact ID collision');
  ids.set(f.id,f);
 }
 const visible=[...ids.values()].filter(f=>!knownAt||Date.parse(f.recordedAt)<=Date.parse(knownAt));
 for(const f of visible)if(f.supersedes){const p=ids.get(f.supersedes);if(!p||p.instrumentId!==f.instrumentId||p.index!==f.index||replaced.has(p.id)||Date.parse(f.recordedAt)<=Date.parse(p.recordedAt))throw new Error('Invalid, cyclic or branching observation correction');replaced.set(p.id,f.id)}
 const grouped=new Map<string,NoteObservation[]>();
 for(const f of visible)if(!replaced.has(f.id)){const rows=grouped.get(f.instrumentId)??[];rows.push(f);grouped.set(f.instrumentId,rows)}
 for(const [id,rows] of grouped){
  const i=instruments.get(id)!,t=i.noteTerms!,results:NoteResult[]=[];let memory=0;
  for(const f of rows.sort((a,b)=>a.index-b.index)){
   const previous=results.at(-1);
   if(f.index!==results.length+1||previous?.terminal)throw new Error('Skipped, repeated or post-terminal issuer observation');
   const terms=t.underliers,level=(x:typeof terms[number])=>new D(f.levels[x.id]),eligible=terms.every(x=>level(x).gte(x.couponBarrier)),call=f.index>=t.firstCallableIndex&&terms.every(x=>level(x).gt(x.callLevel));
   const final=f.index===t.periods.length,terminal=call?'CALL':final?'MATURITY':null;
   const worst=terms.reduce((a,b)=>level(b).mul(a.initial).lt(level(a).mul(b.initial))?b:a);
   const loss=final&&terms.some(x=>level(x).lt(x.trigger)),before=memory;memory=eligible||terminal?0:memory+1;
   const revisions=[f.id];let p=f;while(p.supersedes){revisions.push(p.supersedes);p=ids.get(p.supersedes)!}
   results.push(Object.freeze({...f,levels:Object.freeze({...f.levels}),revisions:Object.freeze(revisions),revisionRecordedAt:Object.freeze(Object.fromEntries(revisions.map(id=>[id,ids.get(id)!.recordedAt]))),memoryBefore:before,memoryAfter:memory,couponEligible:eligible,callEligible:call,terminal,worstUnderlierId:worst.id,couponPerUnit:eligible?new D(t.couponPerNote).mul(before+1).toFixed():'0',principalNumerator:terminal?(loss?new D(t.originalFace).mul(level(worst)).toFixed():t.originalFace):'0',principalDenominator:loss?worst.initial:'1',payDate:t.periods[f.index-1].payDate}));
  }
  Object.defineProperty(i,resultKey,{value:Object.freeze(results)});
 }
}
export function effectiveResults(i:Instrument,date:string){
 const periods=i.noteTerms!.periods.filter(p=>p.fixDate<=date),rows=noteResults(i).filter(r=>r.effectiveDate<=date);
 if(!rows.at(-1)?.terminal&&rows.length!==periods.length)throw new Error('Missing prior or current global observation history for '+i.id);
 return rows;
}
