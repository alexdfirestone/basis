import { isFinancingEvent } from '../core/financing-types.js';
import { isOtcEvent } from '../core/otc-types.js';
import { types } from 'node:util';
import type { AccountingEvent } from '../core/types.js';

// Representation budgets for one volatile write validator. Neither these nor
// the SQL row limit are estimates of the process's heap or RSS.
const maxRows=250_000;
const maxWireBytes=16*1024*1024;
const correctionKeys=new Set(['id','portfolioId','type','amount','effectiveDate','recordedAt','supersedes']);

/** Take a detached scalar copy without invoking application-defined getters.
 * Opaque or extended batches continue through ordinary canonical validation. */
export function singleCashCorrection(items:AccountingEvent[]):AccountingEvent|undefined {
  if(types.isProxy(items)||!Array.isArray(items)||Object.getPrototypeOf(items)!==Array.prototype ||
    items.length!==1||Reflect.ownKeys(items).length!==2)return;
  const event=Object.getOwnPropertyDescriptor(items,'0')?.value;
  if(!event||typeof event!=='object'||types.isProxy(event)||
    (Object.getPrototypeOf(event)!==Object.prototype&&Object.getPrototypeOf(event)!==null))return;
  const keys=Reflect.ownKeys(event);
  if(keys.length!==correctionKeys.size)return;
  const copy:Record<string,string>={};
  for(const key of keys){
    if(typeof key!=='string'||!correctionKeys.has(key))return;
    const descriptor=Object.getOwnPropertyDescriptor(event,key)!;
    if(!descriptor.enumerable||typeof descriptor.value!=='string')return;
    copy[key]=descriptor.value;
  }
  if((copy.type!=='DEPOSIT'&&copy.type!=='WITHDRAWAL')||!copy.supersedes||!copy.id||copy.id.startsWith('['))return;
  return copy as unknown as AccountingEvent;
}

/** A successful full canonical replay is the prerequisite for using this
 * proof. No local replay can attest the validity of the other portfolios. */
export interface CorrectionScope {
  portfolioId:string;
  rows:AccountingEvent[];
  foreignIds:Set<string>;
  wireBytes:number;
}

export function isolatedScope(history:AccountingEvent[],portfolioId:string):CorrectionScope|undefined {
  if(history.length>maxRows||history.some(event=>isFinancingEvent(event.type))||history.some(e=>e.type==='PRIVATE_FUND'||isOtcEvent(e.type))||!history.some(event=>event.portfolioId!==portfolioId))return;
  const localIds=new Set<string>(), foreignIds=new Set<string>();
  const rows:AccountingEvent[]=[];
  let wireBytes=0;
  for(const event of history){
    // A generated successor lot can encode a recursively nested action and
    // predecessor ID. Use full replay whenever the source uses that namespace.
    if(typeof event.id!=='string'||event.id.startsWith('['))return;
    if(event.portfolioId===portfolioId){
      rows.push(event);localIds.add(event.id);wireBytes+=Buffer.byteLength(JSON.stringify(event));
    }else{foreignIds.add(event.id);wireBytes+=Buffer.byteLength(event.id);}
    if(wireBytes>maxWireBytes)return;
  }
  if(!rows.length)return;
  for(const event of history){
    const owners=event.portfolioId===portfolioId?localIds:foreignIds;
    // Every reference the global selector rewrites must stay on its side of
    // the partition. Reject unknown references even in inactive/ignored fields.
    for(const ref of [event.supersedes,event.tradeId,event.declarationId])if(ref!==undefined&&!owners.has(ref))return;
    if(event.lotSelections!==undefined&&(!Array.isArray(event.lotSelections)||
      event.lotSelections.some(lot=>typeof lot?.lotId!=='string'||lot.lotId.startsWith('[')||!owners.has(lot.lotId))))return;
  }
  return {portfolioId,rows:structuredClone(rows),foreignIds,wireBytes};
}

/** Keep only durable, detached rows. A retry consumes no additional space. */
export function appendToScope(scope:CorrectionScope,event:AccountingEvent):CorrectionScope|undefined {
  if(scope.rows.some(row=>row.id===event.id))return scope;
  const wireBytes=scope.wireBytes+Buffer.byteLength(JSON.stringify(event));
  if(wireBytes>maxWireBytes||scope.foreignIds.size+scope.rows.length>=maxRows)return;
  return {...scope,rows:[...scope.rows,event],wireBytes};
}
