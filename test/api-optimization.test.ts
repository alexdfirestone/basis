import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AccountingEngine} from '../src/core/engine.js';
import {accountingReport,consolidate} from '../src/reports/reports.js';
import {holdingsReport} from '../src/reports/holdings.js';
import {EventStore} from '../src/api/store.js';
import {AccountingService,type AccountingReportInput} from '../src/api/service.js';
import type {AccountingEvent} from '../src/core/types.js';
const instrument={id:'E',assetClass:'equity' as const,currency:'USD' as const,name:'Equity'};
const input:AccountingReportInput={asOf:'2025-01-05',prices:{E:'30'},includeJournals:false};
const ev=(id:string,type:AccountingEvent['type'],fields:Partial<AccountingEvent>={}):AccountingEvent=>({id,type,portfolioId:'P',effectiveDate:'2025-01-02',recordedAt:'2025-01-02T00:00:00Z',...fields});
const history:AccountingEvent[]=[ev('fund','DEPOSIT',{amount:'1000',effectiveDate:'2025-01-01',recordedAt:'2025-01-01T00:00:00Z'}),ev('b1','BUY',{instrumentId:'E',quantity:'10',price:'10',settlementDate:'2025-01-03'}),ev('b2','BUY',{instrumentId:'E',quantity:'10',price:'20',settlementDate:'2025-01-03'}),ev('s1','SETTLE',{tradeId:'b1',effectiveDate:'2025-01-03'}),ev('s2','SETTLE',{tradeId:'b2',effectiveDate:'2025-01-03'}),ev('sell','SELL',{instrumentId:'E',quantity:'5',price:'30',disposalMethod:'SPECIFIC',lotSelections:[{lotId:'b2',quantity:'5'}],effectiveDate:'2025-01-04',settlementDate:'2025-01-05'}),ev('s3','SETTLE',{tradeId:'sell',effectiveDate:'2025-01-05'})];
function seed(store:EventStore){store.appendInstruments([instrument]);store.appendEvents(history)}
test('report cache preserves exact results across prices, report kinds, filters and journal choices',()=>{
 const store=new EventStore(':memory:');try{seed(store);const cached=new AccountingService(store),uncached=new AccountingService(store,{maxEntries:0});
 for(const kind of ['accounting','tax-lots','holdings'] as const)for(const query of [input,{...input,prices:{E:'31'}},{...input,portfolioIds:[]},{...input,includeJournals:true},{...input,asOf:'2025-01-02'},{...input,knownAt:'2025-01-01T12:00:00Z'}]){
  const expected=uncached.reportJson(kind,query);assert.equal(cached.reportJson(kind,query),expected);assert.equal(cached.reportJson(kind,query),expected);
 }
 assert.equal(cached.cacheStats().hits,18);assert.equal(cached.cacheStats().misses,18);
 const lots=JSON.parse(cached.reportJson('tax-lots',input));assert.equal(lots.disposals[0].lotId,'b2');assert.equal(lots.disposals[0].realizedPnl,'50');
 }finally{store.close()}
});
test('late corrections invalidate cached cutoffs without losing as-known history or lot selections',()=>{
 const store=new EventStore(':memory:');try{seed(store);const service=new AccountingService(store);const original=service.reportJson('tax-lots',input);assert.equal(service.reportJson('tax-lots',input),original);
 service.appendEvents([ev('b2-corrected','BUY',{instrumentId:'E',quantity:'10',price:'22',settlementDate:'2025-01-03',supersedes:'b2',recordedAt:'2025-01-06T00:00:00Z'})]);
 const corrected=JSON.parse(service.reportJson('tax-lots',input));assert.equal(corrected.disposals[0].lotId,'b2-corrected');assert.equal(corrected.disposals[0].realizedPnl,'40');
 assert.equal(service.reportJson('tax-lots',{...input,knownAt:'2025-01-05T23:59:59Z'}),original);
 }finally{store.close()}
});
test('failed validation leaves database, cache-visible results and audit head unchanged',()=>{
 const store=new EventStore(':memory:');try{seed(store);const service=new AccountingService(store);const before=service.reportJson('accounting',input),integrity=store.verifyIntegrity();
 assert.throws(()=>service.appendEvents([ev('extra','DEPOSIT',{amount:'100'}),ev('bad','WITHDRAWAL',{amount:'1000000'})]),/Insufficient/);
 assert.deepEqual(store.verifyIntegrity(),integrity);assert.equal(store.events().length,history.length);assert.equal(service.reportJson('accounting',input),before);
 assert.throws(()=>service.appendEvents([{...history[5],lotSelections:[{lotId:'b1',quantity:'5'}]}]),/Conflicting/);
 assert.equal(service.reportJson('accounting',input),before);
 }finally{store.close()}
});
test('external writer instrument, policy and event changes invalidate cached results',()=>{
 const dir=mkdtempSync(join(tmpdir(),'portfolio-cache-')),path=join(dir,'book.sqlite');const first=new EventStore(path),second=new EventStore(path);try{
 seed(first);const service=new AccountingService(first);const before=service.reportJson('accounting',input);assert.equal(service.reportJson('accounting',input),before);
 second.appendInstruments([{...instrument,id:'OTHER'}]);assert.equal(service.reportJson('accounting',input),before);assert.equal(service.cacheStats().misses,2);
 second.appendBookPolicies([{portfolioId:'Q',instrumentId:'OTHER',method:'POOLED_AVERAGE'}]);assert.equal(service.reportJson('accounting',input),before);assert.equal(service.cacheStats().misses,3);
 second.appendEvents([ev('extra','DEPOSIT',{amount:'100',effectiveDate:'2025-01-05'})]);const after=service.reportJson('accounting',input);assert.notEqual(after,before);assert.equal(service.cacheStats().misses,4);
 assert.equal(JSON.parse(after).total.nav,'1400');
 }finally{first.close();second.close();rmSync(dir,{recursive:true,force:true})}
});
test('cache limits evict least-recently-used responses and never cache oversize responses',()=>{
 const store=new EventStore(':memory:');try{seed(store);const service=new AccountingService(store,{maxEntries:2,maxBytes:100000});
 service.reportJson('accounting',input);service.reportJson('tax-lots',input);service.reportJson('accounting',{...input,prices:{E:'99'}});assert.equal(service.cacheStats().entries,2);service.reportJson('accounting',input);assert.equal(service.cacheStats().misses,4);assert.ok(service.cacheStats().bytes<=100000);
 const tiny=new AccountingService(store,{maxEntries:20,maxBytes:10});tiny.reportJson('accounting',input);tiny.reportJson('accounting',input);assert.deepEqual(tiny.cacheStats(),{hits:0,misses:2,entries:0,bytes:0});
 }finally{store.close()}
});
test('validated append holds a writer lock over validation and rejects failed callbacks atomically',()=>{
 const dir=mkdtempSync(join(tmpdir(),'portfolio-lock-')),path=join(dir,'book.sqlite');const first=new EventStore(path),second=new EventStore(path);try{
 first.appendInstruments([instrument]);second.db.exec('PRAGMA busy_timeout=0');
 first.validateAndAppendEvents([history[0]],()=>{assert.throws(()=>second.appendEvents([ev('other','DEPOSIT',{amount:'1'})]),/locked/)});
 assert.equal(first.events().length,1);const before=first.verifyIntegrity();assert.throws(()=>first.validateAndAppendEvents([history[1]],()=>{throw new Error('failed validation')}),/failed validation/);assert.deepEqual(first.verifyIntegrity(),before);
 }finally{first.close();second.close();rmSync(dir,{recursive:true,force:true})}
});
test('failed SQL insertion cannot publish prepared engine changes',()=>{
 const store=new EventStore(':memory:');try{
 store.appendInstruments([instrument]);const service=new AccountingService(store);service.appendEvents([history[0]]);
 store.db.exec("CREATE TEMP TRIGGER reject_event BEFORE INSERT ON events WHEN NEW.id='fail-insert' BEGIN SELECT RAISE(ABORT,'forced persistence failure'); END;");
 assert.throws(()=>service.appendEvents([ev('extra-cash','DEPOSIT',{amount:'10000'}),ev('fail-insert','DEPOSIT',{amount:'1'})]),/forced persistence failure/);
 assert.equal(store.events().length,1);
 assert.throws(()=>service.appendEvents([ev('too-much','WITHDRAWAL',{amount:'5000'})]),/Insufficient/);
 service.appendEvents([ev('valid-withdrawal','WITHDRAWAL',{amount:'100'})]);
 assert.equal(JSON.parse(service.reportJson('accounting',input)).total.cash,'900');
 }finally{store.close()}
});
test('incremental validation detects external writers and rebuilds on service restart',()=>{
 const dir=mkdtempSync(join(tmpdir(),'portfolio-write-cache-')),path=join(dir,'book.sqlite');const first=new EventStore(path),second=new EventStore(path);try{
 first.appendInstruments([instrument]);const service=new AccountingService(first);service.appendEvents([history[0]]);
 second.appendEvents([ev('external-fund','DEPOSIT',{amount:'5000'})]);
 service.appendEvents([ev('withdraw-external','WITHDRAWAL',{amount:'3000'})]);
 assert.equal(JSON.parse(service.reportJson('accounting',input)).total.cash,'3000');
 assert.equal(service.validationStats().rebuilds,2);assert.equal(service.validationStats().incrementalBatches,2);
 const restarted=new AccountingService(first);restarted.appendEvents([ev('restart-withdrawal','WITHDRAWAL',{amount:'100'})]);
 assert.equal(JSON.parse(restarted.reportJson('accounting',input)).total.cash,'2900');assert.equal(restarted.validationStats().rebuilds,1);
 }finally{first.close();second.close();rmSync(dir,{recursive:true,force:true})}
});
test('prepared projection revision is captured before any subsequent external commit',()=>{
 const dir=mkdtempSync(join(tmpdir(),'portfolio-revision-')),path=join(dir,'book.sqlite');const first=new EventStore(path),second=new EventStore(path);try{
 first.appendInstruments([instrument]);const result=first.prepareAndAppendEvents([history[0]],revision=>({before:revision}));assert.notEqual(result.revision,result.prepared.before);
 second.appendEvents([ev('external','DEPOSIT',{amount:'1'})]);assert.notEqual(first.revisionToken(),result.revision);
 }finally{first.close();second.close();rmSync(dir,{recursive:true,force:true})}
});

test('holdings cache responds to price changes, external trades and late corrections',()=>{
 const dir=mkdtempSync(join(tmpdir(),'portfolio-holdings-cache-')),path=join(dir,'book.sqlite');const first=new EventStore(path),second=new EventStore(path);try{
 seed(first);const service=new AccountingService(first);const before=JSON.parse(service.reportJson('holdings',input));assert.equal(before.holdings[0].quantity,'15');assert.equal(before.holdings[0].cleanMarketValue,'450');
 const repriced=JSON.parse(service.reportJson('holdings',{...input,prices:{E:'40'}}));assert.equal(repriced.holdings[0].cleanMarketValue,'600');
 second.appendEvents([ev('extra-buy','BUY',{instrumentId:'E',quantity:'2',price:'25',effectiveDate:'2025-01-05',settlementDate:'2025-01-06'})]);const after=JSON.parse(service.reportJson('holdings',input));assert.equal(after.holdings[0].quantity,'17');assert.equal(after.holdings[0].cleanMarketValue,'510');
 second.appendEvents([ev('correct-buy','BUY',{instrumentId:'E',quantity:'2',price:'26',effectiveDate:'2025-01-05',settlementDate:'2025-01-06',supersedes:'extra-buy',recordedAt:'2025-01-07T00:00:00Z'})]);const corrected=JSON.parse(service.reportJson('holdings',input));assert.equal(Number(corrected.holdings[0].cleanCostBasis)-Number(after.holdings[0].cleanCostBasis),2);
 }finally{first.close();second.close();rmSync(dir,{recursive:true,force:true})}
});

test('ordinary batches use incremental validation while corrections and backdates fall back to replay',()=>{
 const store=new EventStore(':memory:');try{
 store.appendInstruments([instrument]);const service=new AccountingService(store);service.appendEvents(history.slice(0,3));service.appendEvents(history.slice(3));
 assert.deepEqual(service.validationStats(),{incrementalBatches:2,rebuilds:1,replayFallbacks:0});
 service.appendEvents([ev('earlier','DEPOSIT',{amount:'1',effectiveDate:'2025-01-01',recordedAt:'2025-01-06T00:00:00Z'})]);
 assert.equal(service.validationStats().replayFallbacks,1);
 service.appendEvents([ev('b2-fixed','BUY',{instrumentId:'E',quantity:'10',price:'22',settlementDate:'2025-01-03',supersedes:'b2',recordedAt:'2025-01-07T00:00:00Z'})]);
 assert.equal(service.validationStats().replayFallbacks,2);
 const reference=new AccountingService(store,{maxEntries:0});assert.equal(service.reportJson('tax-lots',input),reference.reportJson('tax-lots',input));
 }finally{store.close()}
});

test('accounting and holdings omit retained subledger history without changing any response field',()=>{
 for(const pooled of [false,true]){
 const store=new EventStore(':memory:');try{
 store.appendInstruments([instrument]);if(pooled)store.appendBookPolicies([{portfolioId:'P',instrumentId:'E',method:'POOLED_AVERAGE'}]);
 const events=[...history.map(e=>{const copy={...e};if(pooled){delete copy.disposalMethod;delete copy.lotSelections}return copy}),ev('dividend','DIVIDEND',{instrumentId:'E',amount:'15',effectiveDate:'2025-01-05'})];store.appendEvents(events);
 const full=new AccountingEngine(store.instruments(),{retainJournals:true,retainDisposals:true,pooledAverageCostBooks:pooled?{P:['E']}:undefined});full.replay(events);const states=[...full.states.values()],rows=accountingReport(states,full.instruments,full.modules,input.prices,input.asOf),service=new AccountingService(store);
 for(const includeJournals of [false,true]){
 const expected={asOf:input.asOf,knownAt:null,portfolios:rows,total:consolidate(rows),positions:states.map(s=>({portfolioId:s.portfolioId,positions:[...s.positions.values()].map(p=>({...p,lots:p.lots.filter(l=>Number(l.quantity)>0)}))})),...(includeJournals?{journals:states.flatMap(s=>s.journals)}:{})};assert.deepEqual(JSON.parse(service.reportJson('accounting',{...input,includeJournals})),expected);
 }
 assert.deepEqual(JSON.parse(service.reportJson('holdings',input)),{asOf:input.asOf,knownAt:null,holdings:holdingsReport(states,full.instruments,full.modules,input.prices,input.asOf)});
 }finally{store.close()}
 }
});
