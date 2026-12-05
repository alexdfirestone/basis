import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ReferenceInput, ReferenceOutcome, ReferenceRow } from './reference-contract.js';

const sortRows=(rows:ReferenceRow[])=>rows.sort((a,b)=>JSON.stringify([a.portfolioId,a.instrumentId,a.lotId,a.eventId,a.saleEventId,a.type]).localeCompare(JSON.stringify([b.portfolioId,b.instrumentId,b.lotId,b.eventId,b.saleEventId,b.type])));
function normalize(bundle:any,date:string,capital?:Map<string,string>):ReferenceOutcome['checkpoints'][number] {
  return {date,accounting:sortRows(bundle.accounting.map((row:any)=>({...row,...(capital?.has(row.portfolioId)?{contributedCapital:capital.get(row.portfolioId)}:{})}))),
    holdings:sortRows(bundle.holdings.map((row:any)=>({portfolioId:row.portfolioId,instrumentId:row.instrumentId,quantity:row.quantity,costBasis:row.cleanCostBasis,marketValue:row.cleanMarketValue,accruedIncome:row.accruedInterest,unrealizedPnl:row.unrealizedPnl}))),
    lots:sortRows(bundle.openTaxLots.map((row:any)=>({portfolioId:row.portfolioId,instrumentId:row.instrumentId,lotId:row.lotId,quantity:row.remainingQuantity,cost:row.remainingCleanCostBasis,accruedCost:row.remainingPurchasedAccrued,marketValue:row.cleanMarketValue,unrealizedPnl:row.unrealizedCleanPnl,acquiredDate:row.acquiredDate}))),
    income:sortRows(bundle.incomeTaxLots.map((row:any)=>({portfolioId:row.portfolioId,instrumentId:row.instrumentId,lotId:row.lotId,eventId:row.eventId,type:row.type,quantity:row.quantity,grossAmount:row.grossAmount,recoveredAccrued:row.recoveredAccrued,earnedIncome:row.earnedIncome,...(row.excessGain!==undefined?{excessGain:row.excessGain}:{})}))),
    disposals:sortRows(bundle.disposalTaxLots.map((row:any)=>Object.fromEntries(['portfolioId','instrumentId','lotId','saleEventId','quantity','cost','proceeds','accruedCost','accruedProceeds','realizedPnl','fees','acquisitionFees','earnedInterest','method','acquiredDate','disposedDate','originalQuantity','originalCost','originalAccruedCost','originalAcquisitionFees'].map(key=>[key,row[key]])))) };
}
export const referenceHash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type ReferenceMode='core'|'service'|'reopened';

/** The implementation boundary gets JSON inputs only. No generator or expected
 * financial value is imported, and a replacement implementation can implement
 * this same outcome contract. */
export async function evaluateReferenceInput(input:ReferenceInput,options:{moduleRoot?:string;mode?:ReferenceMode;invalidProbes?:boolean}={}):Promise<ReferenceOutcome>{
  const moduleRoot=resolve(options.moduleRoot??'dist/src'),mode=options.mode??'core';
  const load=(suffix:string)=>import(pathToFileURL(join(moduleRoot,suffix)).href);
  const [{AccountingEngine},{reportBundle},{ledgerHistory}]=await Promise.all([load('core/engine.js'),load('reports/bundle.js'),load('reports/ledger-history.js')]);
  const value=structuredClone(input),before=referenceHash(value),pooled=value.method==='POOLED_AVERAGE';
  const portfolioIds=[...new Set(value.events.map(row=>row.portfolioId))];
  const policies=pooled?Object.fromEntries(portfolioIds.map(id=>[id,value.instruments.map(row=>row.id)])):undefined;
  const engineOptions={retainJournals:true,retainDisposals:true,...(policies?{pooledAverageCostBooks:policies}:{defaultDisposalMethod:value.method})};
  const historyInput={checkpoints:value.checkpoints,flowTiming:'end-of-day' as const,...(value.knownAt?{knownAt:value.knownAt}:{})};
  const output:ReferenceOutcome={checkpoints:[]};
  if(mode==='core'){
    for(const checkpoint of value.checkpoints){const engine=new AccountingEngine(value.instruments,engineOptions);engine.replay(value.events,{asOf:checkpoint.date,knownAt:value.knownAt});const states=[...engine.states.values()] as any[];output.checkpoints.push(normalize(reportBundle(states,engine.instruments,engine.modules,checkpoint.prices,checkpoint.date),checkpoint.date,new Map(states.map(s=>[s.portfolioId,s.contributedCapital]))));}
    if(value.history)output.timeWeightedReturn=ledgerHistory(value.instruments,value.events,historyInput,engineOptions).timeWeightedReturn;
  }else{
    const [{EventStore},{AccountingService}]=await Promise.all([load('api/store.js'),load('api/service.js')]);
    const dir=mkdtempSync(join(tmpdir(),'accounting-reference-')),path=join(dir,'reference.sqlite');let store:any;
    let checks=0,rejectedWrites=0;
    try{
      store=new EventStore(path);store.appendInstruments(value.instruments);
      if(pooled)store.appendBookPolicies(portfolioIds.flatMap(portfolioId=>value.instruments.map(instrument=>({portfolioId,instrumentId:instrument.id,method:'POOLED_AVERAGE'}))));
      let service=new AccountingService(store);
      // One event per append exercises settlement and correction transaction boundaries.
      for(const event of value.events)service.appendEvents([event]);
      if(mode==='reopened'){store.close();store=new EventStore(path);service=new AccountingService(store)}
      for(const checkpoint of value.checkpoints){const bundle=JSON.parse(service.reportJson('bundle',{asOf:checkpoint.date,knownAt:value.knownAt,prices:checkpoint.prices,includeJournals:false}));output.checkpoints.push(normalize(bundle,checkpoint.date));}
      if(value.history){const result=JSON.parse(service.ledgerHistoryJson(historyInput));output.timeWeightedReturn=result.timeWeightedReturn;
        const capitalHistories=portfolioIds.length===1?new Map([[portfolioIds[0],result]]):new Map(portfolioIds.map(portfolioId=>[portfolioId,JSON.parse(service.ledgerHistoryJson({...historyInput,portfolioIds:[portfolioId]}))]));
        for(const row of output.checkpoints)for(const accounting of row.accounting){const snapshot=capitalHistories.get(accounting.portfolioId)?.snapshots.find((s:any)=>s.date===row.date);if(!snapshot)throw Error('Missing actual portfolio capital history');accounting.contributedCapital=snapshot.contributedCapital;}
      }
      const integrity=store.verifyIntegrity();if(!integrity)throw Error('Missing SQLite integrity result');checks++;
      if(options.invalidProbes!==false&&value.events.length){
        const reportInput={asOf:value.checkpoints.at(-1)!.date,prices:value.checkpoints.at(-1)!.prices,knownAt:value.knownAt,includeJournals:false};
        const originalReport=service.reportJson('bundle',reportInput),revision=store.revisionToken(),originalCount=store.events().length;
        const deposit=value.events.find(e=>e.type==='DEPOSIT');
        const candidates=[...(deposit?[{...deposit,amount:'999999999999999999999999999999'}]:[]),{id:'invalid-negative-capital',portfolioId:portfolioIds[0],type:'DEPOSIT',amount:'-1',effectiveDate:reportInput.asOf,recordedAt:'2025-12-01T00:00:00Z'}];
        for(const invalid of candidates){let rejected=false;try{service.appendEvents([invalid])}catch{rejected=true}if(!rejected)throw Error('Invalid write was accepted: '+invalid.id);rejectedWrites++;if(store.revisionToken()!==revision||store.events().length!==originalCount||service.reportJson('bundle',reportInput)!==originalReport)throw Error('Rejected write changed durable or report state');checks+=3;}
      }
      output.integrity={checks,rejectedWrites,reopened:mode==='reopened'};
    }finally{store?.close();rmSync(dir,{recursive:true,force:true});}
  }
  if(referenceHash(value)!==before)throw Error('Implementation mutated reference input');
  return output;
}
