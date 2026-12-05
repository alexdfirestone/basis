import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountingService } from '../src/api/service.js';
import { EventStore } from '../src/api/store.js';
import { ledgerHistory, type LedgerHistoryInput } from '../src/reports/ledger-history.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { defaultModules, originalModuleDescriptors } from '../src/instruments/index.js';
import { nativeHistoricalModulesEligible } from '../src/core/module-eligibility.js';
import { D } from '../src/core/money.js';

const day=(n:number)=>`2025-01-${String(n).padStart(2,'0')}`;
const event=(id:string,type:AccountingEvent['type'],date:number,fields:Partial<AccountingEvent>={}):AccountingEvent=>
  ({id,type,portfolioId:'A',effectiveDate:day(date),recordedAt:day(date)+'T12:00:00Z',...fields});
const instruments:Instrument[]=[
  {id:'E',assetClass:'equity',currency:'USD',name:'Equity'},
  {id:'U',assetClass:'fund',currency:'USD',name:'Fund'},
];
const source:AccountingEvent[]=[
  event('capital','DEPOSIT',1,{amount:'1000'}),
  event('buy','BUY',1,{instrumentId:'E',quantity:'5',price:'10',settlementDate:day(2)}),
  event('fund','BUY',1,{instrumentId:'U',quantity:'10',price:'10',settlementDate:day(2)}),
  event('settle-buy','SETTLE',2,{tradeId:'buy'}),
  event('settle-fund','SETTLE',2,{tradeId:'fund'}),
  event('buy-high','BUY',2,{instrumentId:'E',quantity:'2',price:'12',settlementDate:day(3)}),
  event('settle-high','SETTLE',3,{tradeId:'buy-high'}),
  event('distribution','FUND_DISTRIBUTION',3,{instrumentId:'U',ordinaryPerShare:'1',capitalGainPerShare:'0',returnOfCapitalPerShare:'0.5',payDate:day(4)}),
  event('sale','SELL',4,{instrumentId:'E',quantity:'1',price:'15',fee:'1',settlementDate:day(5),disposalMethod:'HIFO'}),
  event('payment','FUND_DISTRIBUTION_PAYMENT',4,{instrumentId:'U',declarationId:'distribution',confirmedGrossAmount:'15',election:{kind:'CASH'}}),
  event('settle-sale','SETTLE',5,{tradeId:'sale'}),
  event('split','EQUITY_SPLIT',5,{instrumentId:'E',ratio:'2'}),
];
function request(end=7):LedgerHistoryInput {
  return {flowTiming:'end-of-day',checkpoints:Array.from({length:end},(_,i)=>({date:day(i+1),prices:{E:i>=4?'8':'15',U:i>=2?'8.5':'10'}}))};
}
function seed(store:EventStore){store.appendInstruments(instruments);store.appendEvents(source);}
function reference(store:EventStore,input:LedgerHistoryInput){
  const policies:Record<string,string[]>={};
  for(const p of store.bookPolicies())(policies[p.portfolioId]??=[]).push(p.instrumentId);
  return JSON.stringify(ledgerHistory(store.instruments(),store.events(),input,{pooledAverageCostBooks:policies}));
}
function equalReport(service:AccountingService,store:EventStore,input:LedgerHistoryInput){
  const actual=service.ledgerHistoryJson(input);assert.equal(actual,reference(store,input));return JSON.parse(actual);
}

test('mixed-asset history retains bounded checkpoints independently of response caching and revalues changed marks',()=>{
  const store=new EventStore(':memory:');
  try{
    seed(store);const service=new AccountingService(store,{maxEntries:0,historyCheckpointStride:2,maxHistoryCheckpoints:4});
    equalReport(service,store,request());
    assert.ok(service.historyStats().checkpointCount>0);
    assert.ok(service.historyStats().checkpointCount<=4);
    const revised=request();revised.checkpoints[5].prices.E='9';
    equalReport(service,store,revised);
    assert.ok(service.historyStats().reusedSnapshots>0);
    assert.ok(service.historyStats().replayedEvents<source.length);
    assert.equal(service.cacheStats().entries,0);
    const earlier=request();earlier.checkpoints[1].prices.E='11';
    equalReport(service,store,earlier);
    equalReport(service,store,{...request(),portfolioIds:['A']});
  }finally{store.close()}
});

test('historical response hits remain distinct from projection reuse and source writes invalidate them',()=>{
  const store=new EventStore(':memory:');
  try{
    seed(store);const service=new AccountingService(store,{historyCheckpointStride:2});
    const first=equalReport(service,store,request());
    const stats=service.historyStats();
    assert.deepEqual(JSON.parse(service.ledgerHistoryJson(request())),first);
    assert.equal(service.cacheStats().hits,1);assert.deepEqual(service.historyStats(),stats);
    service.appendEvents([event('later-dividend','DIVIDEND',7,{instrumentId:'E',amount:'3'})]);
    const changed=equalReport(service,store,request());
    assert.notEqual(changed.snapshots.at(-1).nav,first.snapshots.at(-1).nav);
    equalReport(service,store,request(8));
  }finally{store.close()}
});

test('corrections before a retained state and knowledge cutoffs preserve lots and accounting outcomes',()=>{
  const store=new EventStore(':memory:');
  try{
    seed(store);const service=new AccountingService(store,{maxEntries:0,historyCheckpointStride:1,maxHistoryCheckpoints:8});
    equalReport(service,store,request());
    service.appendEvents([{...source.find(e=>e.id==='buy-high')!,id:'corrected-buy',quantity:'3',supersedes:'buy-high',recordedAt:day(8)+'T12:00:00Z'}]);
    equalReport(service,store,request());
    equalReport(service,store,{...request(),knownAt:day(7)+'T23:59:59Z'});
    equalReport(service,store,{...request(),knownAt:day(8)+'T23:59:59Z'});
    const lotInput={asOf:day(7),prices:request().checkpoints.at(-1)!.prices,includeJournals:false};
    const lots=JSON.parse(service.reportJson('tax-lots',lotInput));
    assert.equal(lots.openLots.reduce((n:number,l:{instrumentId:string;remainingQuantity:string})=>n+(l.instrumentId==='E'?Number(l.remainingQuantity):0),0),14);
  }finally{store.close()}
});

test('external writes, new instruments and pooled book policies invalidate cached source assumptions',()=>{
  const folder=mkdtempSync(join(tmpdir(),'incremental-history-service-'));
  const store=new EventStore(join(folder,'ledger.sqlite'));let writer:EventStore|undefined;
  try{
    seed(store);const service=new AccountingService(store,{maxEntries:0,historyCheckpointStride:2});
    equalReport(service,store,request());writer=new EventStore(store.path);
    writer.appendEvents([event('external-dividend','DIVIDEND',3,{instrumentId:'E',amount:'2',recordedAt:day(9)+'T00:00:00Z'})]);
    equalReport(service,store,request());
    writer.appendInstruments([{id:'V',name:'Second fund',assetClass:'fund',currency:'USD'}]);
    writer.appendBookPolicies([{portfolioId:'B',instrumentId:'V',method:'POOLED_AVERAGE'}]);
    writer.appendEvents([event('capital-B','DEPOSIT',1,{portfolioId:'B',amount:'100'})]);
    const result=equalReport(service,store,request());
    assert.equal(result.snapshots[0].portfolios.length,2);
    equalReport(service,store,{...request(),portfolioIds:['B']});
  }finally{writer?.close();store.close();rmSync(folder,{recursive:true,force:true})}
});

test('failed source updates and failed valuations do not publish stale or partial history',()=>{
  const store=new EventStore(':memory:');
  try{
    seed(store);const service=new AccountingService(store,{maxEntries:0,historyCheckpointStride:2});
    const before=equalReport(service,store,request());const count=store.events().length;
    assert.throws(()=>service.appendEvents([event('bad-sale','SELL',6,{instrumentId:'E',quantity:'1000',price:'10',settlementDate:day(7)})]));
    assert.equal(store.events().length,count);assert.deepEqual(equalReport(service,store,request()),before);
    const missing=request();missing.checkpoints[4].prices={E:'8'} as typeof missing.checkpoints[number]['prices'];
    assert.throws(()=>service.ledgerHistoryJson(missing),/price/i);
    assert.deepEqual(equalReport(service,store,request()),before);
    store.appendEvents([event('invalid-unselected','WITHDRAWAL',2,{portfolioId:'OTHER',amount:'1'})]);
    assert.throws(()=>service.ledgerHistoryJson({...request(),portfolioIds:['A']}),/Insufficient cash/);
  }finally{store.close()}
});

test('zero and exceeded history bounds use canonical reports while keeping serialized response cache',()=>{
  for(const limit of [{maxHistoryEvents:0},{maxHistoryCheckpoints:0},{maxHistoryBytes:0},{maxHistoryBytes:1},{maxHistoryEvents:1}]){
    const store=new EventStore(':memory:');
    try{
      seed(store);const service=new AccountingService(store,limit);
      equalReport(service,store,request());
      assert.equal(service.historyStats().fallback,true);assert.equal(service.historyStats().checkpointCount,0);
      service.ledgerHistoryJson(request());assert.equal(service.cacheStats().hits,1);
    }finally{store.close()}
  }
  const store=new EventStore(':memory:');
  try{for(const options of [{historyCheckpointStride:0},{maxHistoryEvents:-1},{maxHistoryBytes:NaN},{maxHistoryCheckpoints:1.5}])assert.throws(()=>new AccountingService(store,options));}
  finally{store.close()}
});

test('service forwards coverage checkpoint retention for old-price revisions',()=>{
  const store=new EventStore(':memory:');
  try{
    seed(store);const service=new AccountingService(store,{maxEntries:0,historyCheckpointStride:1,
      maxHistoryCheckpoints:2,historyCheckpointRetention:'coverage'});
    equalReport(service,store,request());
    const revised=request();revised.checkpoints[1].prices.E='13';
    equalReport(service,store,revised);
    assert.equal(service.historyStats().restoredDate,day(1));
    assert.ok(service.historyStats().checkpointCount<=2);
  }finally{store.close()}
});

test('service forwards sticky scope retention without evicting the main history for a one-off portfolio view',()=>{
  const store=new EventStore(':memory:');
  try{
    seed(store);const service=new AccountingService(store,{maxEntries:0,historyCheckpointStride:2,historyScopeRetention:'sticky'});
    equalReport(service,store,request());
    equalReport(service,store,{...request(),portfolioIds:['A']});
    assert.equal(service.historyStats().transient,true);
    equalReport(service,store,request());
    assert.equal(service.historyStats().transient,false);
    assert.equal(service.historyStats().reusedSnapshots,request().checkpoints.length);
    assert.equal(service.historyStats().replayedEvents,0);
  }finally{store.close()}
});

test('service rejects unknown history retention policies',()=>{
  const store=new EventStore(':memory:');
  try{
    assert.throws(()=>new AccountingService(store,{historyCheckpointRetention:'oldest' as never}),/retention policy/);
    assert.throws(()=>new AccountingService(store,{historyScopeRetention:'all' as never}),/retention policy/);
  }finally{store.close()}
});

test('service can derive narrower portfolio histories from private all-portfolio valuations',()=>{
  const store=new EventStore(':memory:');
  try{
    seed(store);store.appendEvents([event('other-capital','DEPOSIT',1,{portfolioId:'B',amount:'200'})]);
    const service=new AccountingService(store,{maxEntries:0,historyCheckpointStride:2,historyBookValuationReuse:true});
    equalReport(service,store,request());
    const subset=equalReport(service,store,{...request(),portfolioIds:['A']});
    assert.ok(service.historyStats().subsetSnapshots>0);
    assert.equal(service.historyStats().replayedEvents,0);
    assert.deepEqual(subset.snapshots.map((s:{portfolios:{portfolioId:string}[]})=>s.portfolios.map(p=>p.portfolioId)),Array.from({length:7},()=>['A']));
    equalReport(service,store,{...request(),portfolioIds:['B']});
  }finally{store.close()}
});

test('all-module descriptor eligibility avoids getters and changed callbacks bypass historical response cache',()=>{
  const store=new EventStore(':memory:');
  const fund=defaultModules.find(m=>m.assetClass==='fund')!;
  const original=Object.getOwnPropertyDescriptor(fund,'marketValue')!;
  try{
    seed(store);const service=new AccountingService(store,{historyCheckpointStride:2});
    equalReport(service,store,request());assert.equal(nativeHistoricalModulesEligible(),true);
    let reads=0;
    Object.defineProperty(fund,'marketValue',{...original,value:(...args:Parameters<typeof fund.marketValue>)=>{reads++;return original.value.apply(fund,args);}});
    assert.equal(nativeHistoricalModulesEligible(),false);
    equalReport(service,store,request());assert.ok(reads>0);assert.equal(service.historyStats().fallback,true);
    Object.defineProperty(fund,'marketValue',{configurable:true,get(){throw new Error('eligibility must not invoke this getter')}});
    assert.equal(nativeHistoricalModulesEligible(),false);
  }finally{Object.defineProperty(fund,'marketValue',original);store.close()}
});

test('Decimal changes disable historical state reuse and restore canonical report behavior',()=>{
  const store=new EventStore(':memory:');const exp=D.toExpPos;
  try{
    seed(store);const service=new AccountingService(store,{historyCheckpointStride:2});equalReport(service,store,request());
    D.set({toExpPos:3});equalReport(service,store,request());assert.equal(service.historyStats().fallback,true);
  }finally{D.set({toExpPos:exp});store.close()}
});

test('public pristine descriptor snapshots cannot be rewritten to admit a changed module callback',()=>{
  const original=originalModuleDescriptors.find(entry=>entry.module.assetClass==='fund')!;
  const expected=original.descriptors.marketValue;
  const method=Object.getOwnPropertyDescriptor(original.module,'marketValue')!;
  const replacement=()=> '0';
  try{
    Object.defineProperty(original.module,'marketValue',{...method,value:replacement});
    assert.throws(()=>Object.defineProperty(expected,'value',{value:replacement}),TypeError);
    assert.equal(nativeHistoricalModulesEligible(),false);
  }finally{Object.defineProperty(original.module,'marketValue',method)}
});

test('cold correction reuses SQL rows once but still rejects an invalid existing source before a corrective replacement',()=>{
  const store=new EventStore(':memory:');
  try{
    seed(store);const read=store.events.bind(store);let reads=0;store.events=()=>{reads++;return read()};
    const service=new AccountingService(store);service.appendEvents([event('capital-revision','DEPOSIT',1,{amount:'1100',supersedes:'capital',recordedAt:day(9)+'T00:00:00Z'})]);
    assert.equal(reads,1);equalReport(service,store,request());
  }finally{store.close()}
  const bad=new EventStore(':memory:');
  try{
    bad.appendEvents([event('bad','WITHDRAWAL',1,{amount:'1'})]);
    const service=new AccountingService(bad);
    assert.throws(()=>service.appendEvents([event('replacement','DEPOSIT',1,{amount:'1',supersedes:'bad',recordedAt:day(2)+'T00:00:00Z'})]),/Insufficient cash/);
    assert.equal(bad.events().length,1);
  }finally{bad.close()}
});
